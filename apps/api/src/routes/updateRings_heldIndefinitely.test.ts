import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

// The held-indefinitely routes' own work (#13079): validation, ring access and
// what they hand the counting service. The count itself is pinned on real
// Postgres by ringHeldIndefinitely.integration.test.ts.

const RING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '55555555-5555-4555-8555-555555555555';
const DEVICES = new Map([['policy-1', ['device-1']]]);

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/ringHeldIndefinitely', () => ({ loadRingHeldIndefinitely: vi.fn() }));
vi.mock('./updateRingsHelpers', () => ({
  resolveRingDeviceCountsWithWarnings: vi.fn(),
  resolveRingDeviceIdsWithWarnings: vi.fn(),
  resolveRingDevicesByPolicy: vi.fn(),
}));
vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), execute: vi.fn() },
  runOutsideDbContext: vi.fn(),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));
vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    buildOrgAccessClosures: actual.buildOrgAccessClosures,
    authMiddleware: vi.fn(),
    requireScope: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
    requirePermission: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
    requireMfa: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  };
});

import { db } from '../db';
import { authMiddleware, buildOrgAccessClosures } from '../middleware/auth';
import { loadRingHeldIndefinitely } from '../services/ringHeldIndefinitely';
import { resolveRingDevicesByPolicy } from './updateRingsHelpers';
import { updateRingRoutes } from './updateRings';

const app = new Hono().route('/update-rings', updateRingRoutes);
const ring = { id: RING_ID, partnerId: PARTNER_ID, deferralDays: 7 };

function selectReturns(rows: unknown[]) {
  const where = { limit: vi.fn().mockResolvedValue(rows), orderBy: vi.fn().mockResolvedValue(rows) };
  vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(() => where) })) } as never);
}

const preview = (body: unknown) => app.request(`/update-rings/${RING_ID}/held-indefinitely/preview`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

describe('update ring held-indefinitely routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-1', email: 'partner@example.com', name: 'Partner User' },
        scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID],
        ...buildOrgAccessClosures([ORG_ID]),
      });
      return next();
    });
    vi.mocked(resolveRingDevicesByPolicy).mockResolvedValue(new Map([[RING_ID, DEVICES]]));
    vi.mocked(loadRingHeldIndefinitely).mockResolvedValue({ patchIds: ['p1', 'p2'], deviceCount: 4 });
    vi.mocked(db.execute).mockResolvedValue([{ nestloop: 'on', jit: 'off' }] as never);
  });

  it('answers a count per ring, on its own path and not as a ring id', async () => {
    selectReturns([ring]);
    const res = await app.request('/update-rings/held-indefinitely');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [{ ringId: RING_ID, patchCount: 2, deviceCount: 4 }] });
    expect(vi.mocked(loadRingHeldIndefinitely).mock.calls[0]![0]).toMatchObject({ ring, devicesByPolicy: DEVICES });
  });

  it('counts with the planner settings of a whole-ring read, and puts the prior ones back', async () => {
    selectReturns([ring]);
    await preview({ deferralDays: 7 });
    const statements = vi.mocked(db.execute).mock.calls.map(([query]) => new PgDialect().sqlToQuery(query as SQL));
    expect(statements).toHaveLength(2);
    expect(statements[0]!.sql).toContain("set_config('enable_nestloop', 'off', true)");
    expect(statements[1]!.params).toEqual(['on', 'off']);
    const [before, after] = vi.mocked(db.execute).mock.invocationCallOrder;
    const [count] = vi.mocked(loadRingHeldIndefinitely).mock.invocationCallOrder;
    expect(before).toBeLessThan(count!);
    expect(count).toBeLessThan(after!);
  });

  it('leaves the planner settings alone for a ring without devices', async () => {
    selectReturns([ring]);
    vi.mocked(resolveRingDevicesByPolicy).mockResolvedValue(new Map([[RING_ID, new Map()]]));
    expect((await app.request('/update-rings/held-indefinitely')).status).toBe(200);
    expect(loadRingHeldIndefinitely).toHaveBeenCalledTimes(1);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('fails instead of answering 0 when the rings\' devices cannot be resolved', async () => {
    selectReturns([ring]);
    vi.mocked(resolveRingDevicesByPolicy).mockRejectedValueOnce(new Error('db down'));
    expect((await app.request('/update-rings/held-indefinitely')).status).toBe(500);
  });

  it('hands the unsaved settings to the count, and writes nothing', async () => {
    selectReturns([ring]);
    const draft = {
      deferralDays: 14,
      autoApprove: { enabled: true, severities: ['critical'], deferralDays: 14 },
      categoryRules: [{ category: 'security', autoApprove: true, deferralDaysOverride: 3 }],
    };
    const res = await preview(draft);
    expect(await res.json()).toEqual({ data: { patchCount: 2, deviceCount: 4 } });
    expect(vi.mocked(loadRingHeldIndefinitely).mock.calls[0]![0].draft).toMatchObject(draft);
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('refuses a preview for another partner\'s ring, before any count', async () => {
    selectReturns([{ ...ring, partnerId: '44444444-4444-4444-8444-444444444444' }]);
    expect((await preview({ deferralDays: 7 })).status).toBe(403);
    expect(loadRingHeldIndefinitely).not.toHaveBeenCalled();
  });

  // The rings tab links its count to the list, and both follow the header's organization.
  it.each([
    ['the counts', (orgId: string) => app.request(`/update-rings/held-indefinitely?orgId=${orgId}`)],
    ['the list', (orgId: string) => app.request(`/update-rings/${RING_ID}/patches?held=indefinitely&orgId=${orgId}`)],
  ])('refuses %s for an organization outside the caller\'s access, before any read', async (_label, send) => {
    expect((await send('99999999-9999-4999-8999-999999999999')).status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('counts only the devices of the organization in the header', async () => {
    selectReturns([ring]);
    await app.request(`/update-rings/held-indefinitely?orgId=${ORG_ID}`);
    const scope = vi.mocked(loadRingHeldIndefinitely).mock.calls[0]![0].deviceScope!;
    expect(new PgDialect().sqlToQuery(and(...scope)!).sql.match(/"devices"\."org_id" = \$/g)).toHaveLength(2);
  });

  it.each([
    ['a deferral out of range', () => preview({ deferralDays: 900 })],
    ['an unknown held filter', () => app.request(`/update-rings/${RING_ID}/patches?held=yes`)],
  ])('rejects %s', async (_label, send) => {
    expect((await send()).status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });
});
