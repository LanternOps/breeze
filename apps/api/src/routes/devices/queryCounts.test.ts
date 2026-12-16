import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const ORG_A = '11111111-1111-4111-8111-111111111111';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  runOnDbTransaction: vi.fn((_tx: unknown, fn: () => unknown) => fn()),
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

/** Every statement the counts read sent (JIT off excluded), rendered, and the row it answers with. */
const reads = vi.hoisted(() => ({ statements: [] as string[], row: {} as Record<string, unknown> }));

vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run({
      execute: async (query: SQL) => {
        const text = new PgDialect().sqlToQuery(query).sql;
        if (text.includes("set_config('jit'")) return [];
        reads.statements.push(text);
        return [reads.row];
      },
    })),
  };
});

import { deviceQueryCountsRoutes } from './queryCounts';
import { PERMISSIONS } from '../../services/permissions';

const app = new Hono().route('/devices', deviceQueryCountsRoutes);
const QUERY = {
  scope: {},
  class: 'agent',
  page: 1,
  pageSize: 50,
  include: [{ name: 'onedrive', args: {} }],
  filter: { operator: 'AND', conditions: [{ field: 'onedrive.reported', operator: 'equals', value: true }] },
};
const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const post = (body: unknown) => app.request('/devices/query/counts', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

beforeEach(() => {
  reads.statements.length = 0;
  reads.row = {};
  gates.denyPermission = false;
});

describe('POST /devices/query/counts', () => {
  it('requires DEVICES_READ and an organization, partner or system scope, as the list', async () => {
    expect(gates.permissions).toContainEqual([PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action]);
    expect(gates.scopes).toContainEqual(['organization', 'partner', 'system']);
    gates.denyPermission = true;
    expect((await post({ query: QUERY, counts: [{ key: 'total' }] })).status).toBe(403);
    expect(reads.statements).toHaveLength(0);
  });

  it('answers each count by key from one statement over the list\'s matching set', async () => {
    reads.row = { count_0: 5, count_1: 3, count_2: 0 };
    const res = await post({
      query: QUERY,
      counts: [
        { key: 'total' },
        { key: 'signedIn', filter: where({ field: 'onedrive.signedIn', operator: 'equals', value: true }) },
        { key: 'withDrift', filter: where({ field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }) },
      ],
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { counts: Record<string, number>; evaluatedAt: string };
    expect(body.counts).toEqual({ total: 5, signedIn: 3, withDrift: 0 });
    expect(typeof body.evaluatedAt).toBe('string');

    expect(reads.statements).toHaveLength(1);
    const [statement] = reads.statements;
    // One scan of the agent class, each count a FILTER over it; no row or projection value is read.
    expect(statement).toMatch(/SELECT count\(\*\) AS count_0, count\(\*\) FILTER \(WHERE .*\) AS count_1, count\(\*\) FILTER \(WHERE .*\) AS count_2 FROM "devices" WHERE/s);
    expect(statement).not.toContain('UNION ALL');
    expect(statement!.match(/count\(\*\) FILTER/g)).toHaveLength(2);
    expect(statement).not.toContain('list_proj_onedrive');
    // The list's exclusions and the preset are in the scan's WHERE.
    expect(statement).toContain('"is_ephemeral"');
    expect(statement).toContain('"devices"."status" <>');
    expect(statement).toContain('unassigned_pool');
    expect(statement).toContain('onedrive_device_state');
  });

  it('a missing count reads as 0, never as a missing key', async () => {
    reads.row = {};
    const res = await post({ query: QUERY, counts: [{ key: 'total' }] });
    expect(await res.json()).toMatchObject({ counts: { total: 0 } });
  });

  it('a body that is not JSON, no count, over 8 counts, a duplicate or malformed key is 400 before any statement', async () => {
    const bad = [
      '{not json',
      { query: QUERY },
      { query: QUERY, counts: [] },
      { query: QUERY, counts: Array.from({ length: 9 }, (_, i) => ({ key: `k${i}` })) },
      { query: QUERY, counts: [{ key: 'a' }, { key: 'a' }] },
      { query: QUERY, counts: [{ key: '1st' }] },
      { query: QUERY, counts: [{ key: 'a', extra: 1 }] },
      { query: { ...QUERY, pageSize: 7 }, counts: [{ key: 'a' }] },
    ];
    for (const body of bad) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY' });
    }
    expect(reads.statements).toHaveLength(0);
  });

  it('a count\'s unknown field or refused value is 400 at that count\'s path, before any statement', async () => {
    const unknown = await post({
      query: QUERY,
      counts: [{ key: 'total' }, { key: 'x', filter: where({ field: 'onedrive.nope', operator: 'equals', value: true }) }],
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts', 1, 'filter', 'conditions', 0, 'field'] } });

    const refused = await post({
      query: QUERY,
      counts: [{ key: 'x', filter: where({ field: 'onedrive.driftCount', operator: 'greaterThan', value: -1 }) }],
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts', 0, 'filter', 'conditions', 0] } });

    // A projection field the query does not include is unknown to a count too.
    const notIncluded = await post({
      query: { ...QUERY, include: undefined, filter: undefined },
      counts: [{ key: 'x', filter: where({ field: 'onedrive.signedIn', operator: 'equals', value: true }) }],
    });
    expect(notIncluded.status).toBe(400);
    expect(reads.statements).toHaveLength(0);
  });

  it('an organization outside the caller is 403, as the list', async () => {
    const res = await post({ query: { ...QUERY, scope: { orgIds: ['33333333-3333-4333-8333-333333333333'] } }, counts: [{ key: 'total' }] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ACCESS_DENIED' });
    expect(reads.statements).toHaveLength(0);
  });

  it('class all sums each count over the three classes, as the list\'s total', async () => {
    reads.row = { count_0: 9 };
    const res = await post({ query: { ...QUERY, class: 'all' }, counts: [{ key: 'total' }] });
    expect(res.status).toBe(200);
    const [statement] = reads.statements;
    expect(statement).toMatch(/from "devices"/i);
    expect(statement).toMatch(/from "discovered_assets"/i);
    expect(statement).toMatch(/from "manual_assets"/i);
    expect(statement).toContain('sum(per_class.count_0)');
  });
});
