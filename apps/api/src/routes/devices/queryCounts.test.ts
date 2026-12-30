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
const reads = vi.hoisted(() => ({
  statements: [] as string[],
  /** The bound parameters of each statement, in order. */
  params: [] as number[],
  row: {} as Record<string, unknown>,
  /** A SQLSTATE the counts read fails with. */
  failWith: null as string | null,
}));

vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run({
      execute: async (query: SQL) => {
        const text = new PgDialect().sqlToQuery(query).sql;
        if (text.includes("set_config('jit'")) return [];
        reads.statements.push(text);
        reads.params.push(new PgDialect().sqlToQuery(query).params.length);
        if (reads.failWith) throw Object.assign(new Error('invalid input syntax'), { code: reads.failWith });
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
  reads.params.length = 0;
  reads.row = {};
  reads.failWith = null;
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
    expect(statement).toMatch(/SELECT count\(\*\) AS count_0, count\(\*\) FILTER \(WHERE .*\) AS count_1, count\(\*\) FILTER \(WHERE .*\) AS count_2 FROM "devices" LEFT JOIN LATERAL .* WHERE/s);
    // The two counts test one read of the device, joined once.
    expect(statement!.match(/\) list_filter_onedrive ON true/g)).toHaveLength(1);
    expect(statement).not.toContain('UNION ALL');
    expect(statement!.match(/count\(\*\) FILTER/g)).toHaveLength(2);
    expect(statement).not.toContain('list_proj_onedrive');
    // The list's exclusions and the preset are in the scan's WHERE.
    expect(statement).toContain('"is_ephemeral"');
    expect(statement).toContain('"devices"."status" <>');
    expect(statement).toContain('unassigned_pool');
    expect(statement).toContain('onedrive_device_state');
  });

  it('an answer without a count\'s column is a fault of ours, never a 0', async () => {
    reads.row = { count_0: 4 };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await post({ query: QUERY, counts: [{ key: 'total' }, { key: 'other' }] });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('"counts"');
    error.mockRestore();
  });

  it('a value the database refuses while counting is 400 with an empty path: its filter cannot be named', async () => {
    reads.failWith = '22P02';
    const res = await post({ query: QUERY, counts: [{ key: 'total' }] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: [] } });
  });

  it('a refusal of the base filter names it under query: semantic and schema alike', async () => {
    const semantic = await post({ query: { ...QUERY, filter: where({ field: 'nope', operator: 'equals', value: 'x' }) }, counts: [{ key: 'total' }] });
    expect(semantic.status).toBe(400);
    expect(await semantic.json()).toMatchObject({ details: { path: ['query', 'filter', 'conditions', 0, 'field'] } });

    const shape = await post({ query: { ...QUERY, filter: where({ field: 'hostname', operator: 'in', value: 'x' }) }, counts: [{ key: 'total' }] });
    expect(shape.status).toBe(400);
    expect(await shape.json()).toMatchObject({ details: { path: ['query', 'filter', 'conditions', 0, 'value'] } });

    const schema = await post({ query: { ...QUERY, filter: where({ field: 'hostname', operator: 'nope', value: 'x' }) }, counts: [{ key: 'total' }] });
    expect(schema.status).toBe(400);
    expect((await schema.json() as { details: { path: unknown[] } }).details.path.slice(0, 2)).toEqual(['query', 'filter']);

    const sort = await post({ query: { ...QUERY, class: 'all', sort: { key: 'cpu', dir: 'asc' } }, counts: [{ key: 'total' }] });
    expect(sort.status).toBe(400);
    expect(await sort.json()).toMatchObject({ details: { path: ['query', 'sort', 'key'] } });
    expect(reads.statements).toHaveLength(0);
  });

  it('a count\'s operand of the wrong shape is 400 at that count\'s value, before any statement', async () => {
    const res = await post({ query: QUERY, counts: [{ key: 'x', filter: where({ field: 'hostname', operator: 'in', value: 'x' }) }] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts', 0, 'filter', 'conditions', 0, 'value'] } });
    expect(reads.statements).toHaveLength(0);
  });

  it('a one-item list where one value is expected counts as that value, in the base and in a count', async () => {
    const statementFor = async (value: unknown) => {
      reads.statements.length = 0;
      reads.row = { count_0: 1 };
      const res = await post({
        query: { ...QUERY, filter: where({ field: 'status', operator: 'equals', value }) },
        counts: [{ key: 'x', filter: where({ field: 'patches.pending', operator: 'equals', value: Array.isArray(value) ? ['no'] : 'no' }) }],
      });
      expect(res.status).toBe(200);
      return reads.statements.at(-1);
    };
    expect(await statementFor(['online'])).toBe(await statementFor('online'));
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
      counts: [{ key: 'x', filter: where({ field: 'managementPosture.detected', operator: 'equals', value: true }) }],
    });
    expect(notIncluded.status).toBe(400);
    expect(await notIncluded.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts', 0, 'filter', 'conditions', 0, 'field'] } });
    expect(reads.statements).toHaveLength(0);
  });

  it('counts by a OneDrive fact alone, without the projection', async () => {
    reads.row = { count_0: 4, count_1: 2 };
    const res = await post({
      query: { ...QUERY, include: undefined, filter: undefined },
      counts: [
        { key: 'signedIn', filter: where({ field: 'onedrive.signedIn', operator: 'equals', value: true }) },
        { key: 'withDrift', filter: where({ field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }) },
      ],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ counts: { signedIn: 4, withDrift: 2 } });
    expect(reads.statements).toHaveLength(1);
    expect(reads.statements[0]).toContain('onedrive_device_state');
    // The read of the folder and library counts is joined although the list does not include the projection.
    expect(reads.statements[0]!.match(/\) list_filter_onedrive ON true/g)).toHaveLength(1);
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

  describe('every count is a list query: base AND count within the list\'s own bounds', () => {
    const leaves = (n: number, prefix = 'h') => Array.from({ length: n }, (_, i) => ({ field: 'hostname', operator: 'equals', value: `${prefix}${i}` }));

    it('a 20-leaf base and a one-leaf count is 400 at that count', async () => {
      const res = await post({ query: { ...QUERY, include: undefined, filter: where(...leaves(20)) }, counts: [{ key: 'total' }, { key: 'one', filter: where(...leaves(1, 'c')) }] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts', 1, 'filter'] } });
      expect(reads.statements).toHaveLength(0);
    });

    it('a 19-leaf base and a one-leaf count passes', async () => {
      reads.row = { count_0: 0 };
      const res = await post({ query: { ...QUERY, include: undefined, filter: where(...leaves(19)) }, counts: [{ key: 'one', filter: where(...leaves(1, 'c')) }] });
      expect(res.status).toBe(200);
    });

    it('a count nested one level deeper than the list allows beside the base is 400', async () => {
      const deep = { operator: 'OR', conditions: [{ operator: 'AND', conditions: [{ operator: 'OR', conditions: leaves(1) }] }] };
      const res = await post({ query: { ...QUERY, include: undefined, filter: where(...leaves(1)) }, counts: [{ key: 'deep', filter: deep }] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ details: { path: ['counts', 0, 'filter'] } });
    });
  });

  describe('one budget over the base filter and every count', () => {
    const LIMIT_CONDITIONS = 64;
    const LIMIT_VALUES = 2000;
    const eq = (i: number) => ({ field: 'hostname', operator: 'equals', value: `h${i}` });
    const list = (n: number, tag: string) => ({ field: 'hostname', operator: 'in', value: Array.from({ length: n }, (_, i) => `${tag}-${i}`) });
    const ALL = { ...QUERY, class: 'all', include: undefined };

    /** `base` leaves on the query, then 8 counts sharing `perCount` leaves as evenly as it splits. */
    function request(baseLeaves: unknown[], countLeaves: unknown[][]) {
      return { query: { ...ALL, filter: where(...baseLeaves) }, counts: countLeaves.map((c, i) => ({ key: `k${i}`, filter: where(...c) })) };
    }

    it(`${LIMIT_CONDITIONS} conditions in all passes with class all; ${LIMIT_CONDITIONS + 1} is 400`, async () => {
      // 8 on the base, 7 on each of 8 counts: 64.
      const base = Array.from({ length: 8 }, (_, i) => eq(i));
      const counts = Array.from({ length: 8 }, (_, c) => Array.from({ length: 7 }, (_, i) => eq(100 + c * 10 + i)));
      reads.row = Object.fromEntries(counts.map((_, i) => [`count_${i}`, 0]));
      expect((await post(request(base, counts))).status).toBe(200);

      const over = await post(request([...base, eq(99)], counts));
      expect(over.status).toBe(400);
      expect(await over.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts'] }, error: expect.stringMatching(/64 conditions/) });
    });

    it(`${LIMIT_VALUES} operand values in all passes with class all, far below the driver's parameter limit; ${LIMIT_VALUES + 1} is 400`, async () => {
      // The base holds 500 values; 3 counts hold 500 each, and 5 more hold one condition each:
      // 2000 values with the 5 single ones taking 5, so the last list is 495.
      const base = [list(500, 'b')];
      const counts = [[list(500, 'c0')], [list(500, 'c1')], [list(495, 'c2')], ...Array.from({ length: 5 }, (_, i) => [eq(i)])];
      reads.row = Object.fromEntries(counts.map((_, i) => [`count_${i}`, 0]));
      const res = await post(request(base, counts));
      expect(res.status).toBe(200);
      // Each filter is compiled once per class: three times here. Still under a quarter of 65,534.
      expect(reads.params[0]).toBeGreaterThan(3 * 2000);
      expect(reads.params[0]).toBeLessThan(16_384);

      const over = await post(request(base, [[list(500, 'c0')], [list(500, 'c1')], [list(496, 'c2')], ...Array.from({ length: 5 }, (_, i) => [eq(i)])]));
      expect(over.status).toBe(400);
      expect(await over.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['counts'] }, error: expect.stringMatching(/2,?000 values/) });
    });
  });
});
