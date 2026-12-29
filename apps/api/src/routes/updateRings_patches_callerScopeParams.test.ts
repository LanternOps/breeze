import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { is, sql, SQL } from 'drizzle-orm';

// The ring patch list with the REAL schema and the real caller device scope
// (services/patchOutstandingDevices.ts): only the database, auth and the ring
// device resolution are replaced, so the statement rendered here is the one
// the route sends.

const RING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const RING_DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
// PostgreSQL refuses a statement with more bind parameters than this.
const PG_MAX_BIND_PARAMS = 65535;

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('./updateRingsHelpers', () => ({
  resolveRingDeviceCounts: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIds: vi.fn().mockResolvedValue([]),
  resolveRingDeviceCountsWithWarnings: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIdsWithWarnings: vi.fn().mockResolvedValue({ deviceIds: [], warnings: [] }),
  resolveRingDevicesByPolicy: vi.fn().mockResolvedValue(new Map()),
}));
// What a ring approves by itself is judged on real Postgres (ringApprovedPatches.integration.test.ts).
vi.mock('../services/ringApprovedPatches', () => ({ loadRingApprovedPatchIds: vi.fn(async () => new Set()) }));
vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), execute: vi.fn(async () => [{ nestloop: 'on', jit: 'on' }]) },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    buildOrgAccessClosures: actual.buildOrgAccessClosures,
    authMiddleware: vi.fn((_c: any, next: any) => next()),
    requireScope: vi.fn(() => async (_c: any, next: any) => next()),
    requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
    requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  };
});

import { db } from '../db';
import { patches } from '../db/schema';
import { authMiddleware, buildOrgAccessClosures } from '../middleware/auth';
import { resolveRingDeviceIdsWithWarnings } from './updateRingsHelpers';
import { updateRingRoutes } from './updateRings';

function orgIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`);
}

function setPartnerAuth(accessibleOrgIds: string[]) {
  vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'partner@example.com', name: 'Partner User' },
      scope: 'partner',
      orgId: null,
      partnerId: PARTNER_ID,
      accessibleOrgIds,
      ...buildOrgAccessClosures(accessibleOrgIds),
    });
    return next();
  });
}

/** Runs GET /:id/patches and returns the list statement's bind parameters. */
async function ringPatchListParams(): Promise<unknown[]> {
  return (await ringPatchListQuery()).params;
}

/** Runs GET /:id/patches and returns the list statement as PostgreSQL receives it. */
async function ringPatchListQuery(): Promise<{ sql: string; params: unknown[] }> {
  vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds: [RING_DEVICE_ID], warnings: [] } as any);
  const firstCall = vi.mocked(db.select).mock.calls.length;
  const listWhere = vi.fn().mockReturnValue({
    orderBy: vi.fn().mockReturnValue({
      limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue([]) })
    })
  });
  vi.mocked(db.select)
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }]) })
      })
    } as any)
    .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: listWhere }) } as any)
    .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 0 }]) }) } as any)
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([]) }) })
    } as any);

  const app = new Hono();
  app.route('/update-rings', updateRingRoutes);
  const res = await app.request(`/update-rings/${RING_ID}/patches`, { method: 'GET' });
  expect(res.status).toBe(200);

  const projection = vi.mocked(db.select).mock.calls[firstCall + 1]![0] as Record<string, unknown>;
  const parts = Object.values(projection).filter(
    (v): v is SQL => typeof v === 'object' && v !== null && 'queryChunks' in v,
  );
  parts.push(listWhere.mock.calls[0]![0] as SQL);
  return new PgDialect().sqlToQuery(sql.join(parts, sql`, `));
}

describe('GET /update-rings/:id/patches caller org scope parameters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The caller's organizations are read by the visibility filter and by each
  // identity field's fallback, on both the device and the device-patch table:
  // one parameter per organization per use overflowed at about 8,200
  // organizations.
  it('stays under the bind parameter limit for a partner with 9,000 organizations and a one-device ring', async () => {
    setPartnerAuth(orgIds(9000));

    const params = await ringPatchListParams();

    expect(params.length).toBeLessThan(PG_MAX_BIND_PARAMS);
  });

  it('binds the caller\'s organizations as one array parameter per use, carrying every organization', async () => {
    setPartnerAuth(orgIds(3));
    const small = await ringPatchListParams();
    const ids = orgIds(400);
    setPartnerAuth(ids);
    const large = await ringPatchListParams();

    expect(large.length).toBe(small.length);
    expect(large.filter((p) => typeof p === 'string' && p.startsWith('00000000-0000-4000-9000-'))).toEqual([]);
    const orgArrays = large.filter((p): p is string[] => Array.isArray(p) && p.length === ids.length);
    expect(orgArrays.length).toBeGreaterThan(0);
    for (const arr of orgArrays) expect([...arr].sort()).toEqual([...ids].sort());
  });

  it('filters both the device and its patch row on the caller\'s organizations', async () => {
    setPartnerAuth(orgIds(5));

    const query = await ringPatchListQuery();

    expect(query.sql).toContain('"devices"."org_id" = ANY(');
    expect(query.sql).toContain('"device_patches"."org_id" = ANY(');
  });

  it('keeps a one-organization caller on the plain equality it had', async () => {
    const [only] = orgIds(1);
    setPartnerAuth([only!]);

    const params = await ringPatchListParams();

    expect(params).toContain(only);
    expect(params.some((p) => Array.isArray(p) && p.includes(only))).toBe(false);
  });

  // The web's search over a ring's patches looks in both (#14895).
  it('returns the CVEs of the catalog, and the package ID as the ring or the caller\'s own devices report it', async () => {
    setPartnerAuth(orgIds(2));
    const firstCall = vi.mocked(db.select).mock.calls.length;

    await ringPatchListQuery();

    const projection = vi.mocked(db.select).mock.calls[firstCall + 1]![0] as Record<string, unknown>;
    expect(projection.cveIds).toBe(patches.cveIds);
    const packageId = new PgDialect().sqlToQuery(projection.packageId as SQL);
    expect(packageId.sql).toContain('"reported_package_id"');
    expect(packageId.sql).toContain('"patches"."package_id"');
    // Never the label another tenant's device chose: scoped like the version.
    const version = new PgDialect().sqlToQuery(projection.version as SQL);
    expect(packageId.sql).toBe(version.sql.replaceAll('available_version', 'reported_package_id').replaceAll('"patches"."version"', '"patches"."package_id"'));
    expect(packageId.params).toEqual(version.params);
    expect(packageId.sql).toContain('"devices"."org_id" = ANY(');
  });

  it('with view=catalog, answers 400 to a sort key, a search or a filter the list does not know', async () => {
    setPartnerAuth(orgIds(1));
    const app = new Hono();
    app.route('/update-rings', updateRingRoutes);
    for (const query of ['sortBy=devices', `search=${'x'.repeat(201)}`, 'filter=%7B', 'rows=all', 'rows=selection&page=2']) {
      expect((await app.request(`/update-rings/${RING_ID}/patches?view=catalog&${query}`)).status, query).toBe(400);
    }
    expect(db.select).not.toHaveBeenCalled();
  });

  it('reads the catalog view inside the caller\'s organizations, and stays under the bind parameter limit', async () => {
    setPartnerAuth(orgIds(9000));
    vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds: [RING_DEVICE_ID], warnings: [] } as any);
    const read = { from: vi.fn(), leftJoin: vi.fn(), where: vi.fn(), groupBy: vi.fn(), having: vi.fn(), orderBy: vi.fn().mockResolvedValue([]) };
    for (const step of ['from', 'leftJoin', 'where', 'groupBy', 'having'] as const) read[step].mockReturnValue(read);
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }]) }) }) } as any)
      .mockReturnValueOnce(read as any);
    const app = new Hono();
    app.route('/update-rings', updateRingRoutes);

    const res = await app.request(`/update-rings/${RING_ID}/patches?view=catalog&search=50%25&sortBy=title`);

    expect(res.status).toBe(200);
    expect((await res.json()).pagination).toEqual({ page: 1, limit: 50, total: 0, catalogTotal: 0 });
    // The ring and one read of its rows: no statement for the count, none for the page without rows.
    expect(db.select).toHaveBeenCalledTimes(2);
    const { matches } = vi.mocked(db.select).mock.calls[1]![0] as unknown as { matches: SQL };
    const parts = [matches, ...read.leftJoin.mock.calls.flat(), read.where.mock.calls[0]![0], read.having.mock.calls[0]![0], ...read.orderBy.mock.calls[0]!];
    const statement = new PgDialect().sqlToQuery(sql.join(parts.filter((part) => is(part, SQL)), sql`, `));
    expect(statement.params).toContain('%50\\%%');
    expect(statement.params.length).toBeLessThan(PG_MAX_BIND_PARAMS);
    expect(statement.sql).toContain('"devices"."org_id" = ANY(');
    // Only what one of the caller's devices reported is listed.
    expect(new PgDialect().sqlToQuery(read.having.mock.calls[0]![0] as SQL).sql).toContain('bool_or(');
  });
});
