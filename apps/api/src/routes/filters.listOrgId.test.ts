/**
 * GET /filters honours an explicit `orgId` (#14310): a caller that names an
 * organization it can access gets that organization's saved filters; one it
 * cannot access is refused, as the write routes refuse it; a caller that names
 * none is listed as before. Saved filters are organization-owned (there are no
 * partner-wide ones). A converted row is served from its device group, so the
 * group must belong to the named organization too.
 *
 * The real schema is used so the WHERE clause can be compiled and read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORG_OUTSIDE = '44444444-4444-4444-8444-444444444444';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const FILTER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/filterEngine', () => ({
  FilterQueryTimeoutError: class FilterQueryTimeoutError extends Error {},
  validateFilter: vi.fn(() => ({ valid: true, errors: [] })),
  evaluateFilter: vi.fn(),
  evaluateFilterWithPreview: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('./groups', () => ({ groupSiteAllowed: () => true }));

let auth: Record<string, unknown>;

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', auth);
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { db } from '../db';
import { filterRoutes } from './filters';

const dialect = new PgDialect();

function partnerAuth() {
  return {
    user: { id: 'user-1', email: 'partner@example.test', name: 'Partner User' },
    scope: 'partner',
    orgId: null,
    partnerId: PARTNER_ID,
    accessibleOrgIds: [ORG_A, ORG_B],
    canAccessOrg: (orgId: string) => [ORG_A, ORG_B].includes(orgId),
  };
}

function orgAuth() {
  return {
    user: { id: 'user-2', email: 'org@example.test', name: 'Org User' },
    scope: 'organization',
    orgId: ORG_A,
    partnerId: PARTNER_ID,
    accessibleOrgIds: [ORG_A],
    canAccessOrg: (orgId: string) => orgId === ORG_A,
  };
}

/** Serves one `db.select()` read and records its WHERE clause. */
function serveRead(rows: unknown[] = []) {
  const where = vi.fn(() => Object.assign(Promise.resolve(rows), { orderBy: vi.fn(async () => rows) }));
  vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn(() => ({ where })) } as any);
  return where;
}

function compiled(where: ReturnType<typeof serveRead>) {
  const clause = (where.mock.calls[0] as unknown[] | undefined)?.[0] as SQL | undefined;
  if (!clause) throw new Error('the list read ran no WHERE clause');
  return dialect.sqlToQuery(clause);
}

describe('GET /filters with an explicit orgId (#14310)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/filters', filterRoutes);
  });

  describe('partner-scope caller', () => {
    beforeEach(() => {
      auth = partnerAuth();
    });

    it('lists the named organization only', async () => {
      const where = serveRead();
      const res = await app.request(`/filters?orgId=${ORG_B}`);
      expect(res.status).toBe(200);
      const { sql, params } = compiled(where);
      expect(params).toEqual([ORG_B]);
      expect(sql).toMatch(/"saved_filters"\."org_id" in \(\$1\)/);
    });

    it('lists every accessible organization without one, as before', async () => {
      const where = serveRead();
      const res = await app.request('/filters');
      expect(res.status).toBe(200);
      expect(compiled(where).params).toEqual([ORG_A, ORG_B]);
    });

    it('refuses an organization outside its access and reads nothing', async () => {
      const res = await app.request(`/filters?orgId=${ORG_OUTSIDE}`);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toContain('Access to this organization denied');
      expect(db.select).not.toHaveBeenCalled();
    });

    it('leaves out a converted row whose group now belongs to another organization', async () => {
      serveRead([{
        id: FILTER_ID, orgId: ORG_B, name: 'Old', description: null, conditions: null, createdBy: null,
        createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'), convertedAt: new Date('2026-02-01'),
      }]);
      serveRead([{
        id: FILTER_ID, orgId: ORG_A, siteId: null, name: 'Moved group', description: null, filterConditions: null,
        createdBy: null, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'),
      }]);
      const res = await app.request(`/filters?orgId=${ORG_B}`);
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual([]);
    });
  });

  it('keeps a converted row whose group is in the named organization', async () => {
    auth = partnerAuth();
    serveRead([{
      id: FILTER_ID, orgId: ORG_B, name: 'Old', description: null, conditions: null, createdBy: null,
      createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'), convertedAt: new Date('2026-02-01'),
    }]);
    serveRead([{
      id: FILTER_ID, orgId: ORG_B, siteId: null, name: 'Its group', description: null, filterConditions: null,
      createdBy: null, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'),
    }]);
    const res = await app.request(`/filters?orgId=${ORG_B}`);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([expect.objectContaining({ id: FILTER_ID, name: 'Its group', converted: true })]);
  });

  describe('system-scope caller', () => {
    beforeEach(() => {
      auth = {
        user: { id: 'admin-1', email: 'admin@example.test', name: 'Admin' },
        scope: 'system',
        orgId: null,
        partnerId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
      };
    });

    it('lists the named organization only', async () => {
      const where = serveRead();
      const res = await app.request(`/filters?orgId=${ORG_B}`);
      expect(res.status).toBe(200);
      expect(compiled(where).params).toEqual([ORG_B]);
    });

    it('reads unfiltered without one, as before', async () => {
      const where = serveRead();
      const res = await app.request('/filters');
      expect(res.status).toBe(200);
      expect((where.mock.calls[0] as unknown[])[0]).toBeUndefined();
    });
  });

  describe('organization-scope caller', () => {
    beforeEach(() => {
      auth = orgAuth();
    });

    it('lists its organization, named or not', async () => {
      for (const path of ['/filters', `/filters?orgId=${ORG_A}`]) {
        vi.mocked(db.select).mockReset();
        const where = serveRead();
        const res = await app.request(path);
        expect(res.status, path).toBe(200);
        expect(compiled(where).params, path).toEqual([ORG_A]);
      }
    });

    it('refuses another organization and reads nothing', async () => {
      const res = await app.request(`/filters?orgId=${ORG_B}`);
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  it('refuses a malformed orgId', async () => {
    auth = partnerAuth();
    const res = await app.request('/filters?orgId=not-a-uuid');
    expect(res.status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });
});
