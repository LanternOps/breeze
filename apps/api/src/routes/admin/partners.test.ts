import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const calls: { select?: unknown; from?: unknown; where?: unknown; orderBy?: unknown[]; limit?: unknown } = {};
  const rows: unknown[] = [];
  function chain() {
    const c: Record<string, unknown> = {
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej)
    };
    c.from = (t: unknown) => { calls.from = t; return c; };
    c.where = (w: unknown) => { calls.where = w; return c; };
    c.orderBy = (...o: unknown[]) => { calls.orderBy = o; return c; };
    c.limit = (n: unknown) => { calls.limit = n; return c; };
    return c;
  }
  return { calls, rows, chain };
});

vi.mock('../../db', () => ({
  db: {
    select: vi.fn((fields: unknown) => {
      h.calls.select = fields;
      return h.chain();
    })
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn())
}));

import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { partners } from '../../db/schema/orgs';
import { partnersAdminRoutes } from './partners';

const dialect = new PgDialect();
const render = (fragment: unknown) => dialect.sqlToQuery(fragment as never);

function buildApp() {
  const app = new Hono();
  app.route('/admin', partnersAdminRoutes);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(h.calls)) delete (h.calls as Record<string, unknown>)[k];
  h.rows.length = 0;
});

describe('GET /admin/partners', () => {
  it('empty search returns the first 25 partners by name', async () => {
    const rows = [
      { id: 'p1', name: 'Acme', status: 'active' },
      { id: 'p2', name: 'beta', status: 'suspended' }
    ];
    h.rows.push(...rows);

    const res = await buildApp().request('/admin/partners?search=%20%20');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: rows });

    // Only the three picker columns are read.
    expect(Object.keys(h.calls.select as object).sort()).toEqual(['id', 'name', 'status']);
    expect(h.calls.from).toBe(partners);
    expect(h.calls.limit).toBe(25);

    // A blank search adds no name filter.
    const where = render(h.calls.where);
    expect(where.sql).not.toMatch(/ilike/i);
    expect(where.params).toEqual([]);

    // Ordered by lower(name), then id.
    const order = (h.calls.orderBy ?? []).map((o) => render(o).sql);
    expect(order).toHaveLength(2);
    expect(order[0]).toMatch(/lower\("partners"\."name"\)/);
    expect(order[1]).toMatch(/"partners"\."id"/);

    // Read in a system context outside the request context.
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
  });

  it('search matches part of a name, case-insensitively', async () => {
    const res = await buildApp().request('/admin/partners?search=%20AcMe%20&limit=10');
    expect(res.status).toBe(200);

    const where = render(h.calls.where);
    expect(where.sql).toMatch(/"partners"\."name" ilike \$\d/);
    expect(where.params).toContain('%AcMe%');
    expect(h.calls.limit).toBe(10);
  });

  it('% and _ in the search are matched literally', async () => {
    const res = await buildApp().request(`/admin/partners?search=${encodeURIComponent('50%_off')}`);
    expect(res.status).toBe(200);

    const where = render(h.calls.where);
    expect(where.sql).toMatch(/ilike/);
    expect(where.params).toContain('%50\\%\\_off%');
  });

  it('deleted partners are left out', async () => {
    for (const q of ['', '?search=acme']) {
      vi.clearAllMocks();
      const res = await buildApp().request(`/admin/partners${q}`);
      expect(res.status).toBe(200);
      expect(render(h.calls.where).sql).toMatch(/"partners"\."deleted_at" is null/);
    }
  });

  it('limit above 50 is refused with 400', async () => {
    const app = buildApp();
    expect((await app.request('/admin/partners?limit=51')).status).toBe(400);
    expect((await app.request('/admin/partners?limit=0')).status).toBe(400);
    expect((await app.request(`/admin/partners?search=${'a'.repeat(101)}`)).status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();

    expect((await app.request('/admin/partners?limit=50')).status).toBe(200);
    expect(h.calls.limit).toBe(50);
  });
});
