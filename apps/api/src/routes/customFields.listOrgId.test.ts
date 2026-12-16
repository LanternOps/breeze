/**
 * GET /custom-fields honours an explicit `orgId` (#14310): a caller that names
 * an organization it can access gets that organization's definitions plus the
 * partner-wide ones; one it cannot access is refused, as the write routes
 * refuse it; a caller that names none is listed as before. Narrowing only:
 * the named organization is intersected with what the caller could list anyway.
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

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

let auth: Record<string, unknown>;

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', auth);
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { db } from '../db';
import { customFieldRoutes } from './customFields';

const dialect = new PgDialect();

function partnerAuth() {
  return {
    user: { id: 'user-1', email: 'partner@example.test', name: 'Partner User' },
    scope: 'partner',
    orgId: null,
    partnerId: PARTNER_ID,
    partnerOrgAccess: 'all',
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

/** Serves one list read and records its WHERE clause. */
function serveList(rows: unknown[] = []) {
  const where = vi.fn(() => ({ orderBy: vi.fn().mockResolvedValue(rows) }));
  vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn(() => ({ where })) } as any);
  return where;
}

function compiled(where: ReturnType<typeof serveList>) {
  const clause = (where.mock.calls[0] as unknown[] | undefined)?.[0] as SQL | undefined;
  if (!clause) throw new Error('the list read ran no WHERE clause');
  return dialect.sqlToQuery(clause);
}

describe('GET /custom-fields with an explicit orgId (#14310)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    app = new Hono();
    app.route('/custom-fields', customFieldRoutes);
  });

  describe('partner-scope caller', () => {
    beforeEach(() => {
      auth = partnerAuth();
    });

    it('lists the named organization and the partner-wide definitions only', async () => {
      const where = serveList();
      const res = await app.request(`/custom-fields?orgId=${ORG_B}`);
      expect(res.status).toBe(200);
      const { sql, params } = compiled(where);
      expect(params).toContain(PARTNER_ID);
      expect(params).toContain(ORG_B);
      expect(params).not.toContain(ORG_A);
      expect(sql).toMatch(/"custom_field_definitions"\."partner_id" = \$\d+/);
      expect(sql).toMatch(/"custom_field_definitions"\."org_id" in \(\$\d+\)/);
    });

    it('lists every accessible organization and the partner-wide definitions without one, as before', async () => {
      const where = serveList();
      const res = await app.request('/custom-fields');
      expect(res.status).toBe(200);
      const { params } = compiled(where);
      expect(params).toEqual(expect.arrayContaining([PARTNER_ID, ORG_A, ORG_B]));
    });

    it('refuses an organization outside its access and reads nothing', async () => {
      const res = await app.request(`/custom-fields?orgId=${ORG_OUTSIDE}`);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toContain('Access to this organization denied');
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('organization-scope caller', () => {
    beforeEach(() => {
      auth = orgAuth();
    });

    it('lists its organization and the partner-wide definitions, named or not', async () => {
      for (const path of ['/custom-fields', `/custom-fields?orgId=${ORG_A}`]) {
        vi.mocked(db.select).mockReset();
        const where = serveList();
        const res = await app.request(path);
        expect(res.status, path).toBe(200);
        const { params } = compiled(where);
        expect(params, path).toEqual(expect.arrayContaining([ORG_A, PARTNER_ID]));
        expect(params, path).not.toContain(ORG_B);
      }
    });

    it('refuses another organization and reads nothing', async () => {
      const res = await app.request(`/custom-fields?orgId=${ORG_B}`);
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });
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

    it('lists the named organization and partner-wide definitions', async () => {
      const where = serveList();
      const res = await app.request(`/custom-fields?orgId=${ORG_B}`);
      expect(res.status).toBe(200);
      const { sql, params } = compiled(where);
      expect(params).toEqual([ORG_B]);
      expect(sql).toMatch(/"custom_field_definitions"\."org_id" is null/);
    });

    it('reads unfiltered without one, as before', async () => {
      const where = serveList();
      const res = await app.request('/custom-fields');
      expect(res.status).toBe(200);
      expect((where.mock.calls[0] as unknown[])[0]).toBeUndefined();
    });
  });
});
