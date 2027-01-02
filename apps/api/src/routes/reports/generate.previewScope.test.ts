/**
 * A preview of a saved report (`reportId`) runs with the sites stored on the
 * report, narrowed by the caller's own, as `POST /reports/:id/generate` does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const REPORT_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const SITE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const state = vi.hoisted(() => ({ auth: null as unknown, authority: null as unknown, report: null as unknown }));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('auth', state.auth);
    await next();
  },
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (c: any, next: () => Promise<void>) => {
    c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
    await next();
  },
}));
vi.mock('../../db', () => ({ db: {} }));
vi.mock('../../services/reportGenerationService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/reportGenerationService')>()),
  generateReport: vi.fn(async () => ({ rows: [{ hostname: 'pc-1' }], rowCount: 1 })),
}));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/siteScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/siteScope')>()),
  resolveRequestReportAuthority: vi.fn(async () => state.authority),
}));
vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  getReportWithOrgCheck: vi.fn(async () => state.report),
  ensureOrgAccess: vi.fn(async () => true),
}));

import { generateRoutes } from './generate';
import { getReportWithOrgCheck } from './helpers';
import { generateReport } from '../../services/reportGenerationService';
import { writeRouteAudit } from '../../services/auditEvents';
import { persistedSiteScopeValues, siteScopeFingerprint, type SiteScopeV1 } from '../../services/siteScope';

const everySite: SiteScopeV1 = { version: 1, kind: 'unrestricted', orgId: ORG_A };
const sites = (...siteIds: string[]): SiteScopeV1 => ({ version: 1, kind: 'restricted', orgId: ORG_A, siteIds });
const authorityOf = (scope: SiteScopeV1) => ({
  principalKind: 'user' as const, scope, principalUserId: USER_ID, capturedAt: new Date(), fingerprint: siteScopeFingerprint(scope),
});
const saved = (scope: SiteScopeV1, over: Record<string, unknown> = {}) => ({
  id: REPORT_ID, orgId: ORG_A, partnerId: null, owner: { orgId: ORG_A }, type: 'device_inventory', config: {},
  ...persistedSiteScopeValues(authorityOf(scope) as never), ...over,
});

const post = (body: Record<string, unknown>) => {
  const app = new Hono();
  app.route('/reports', generateRoutes);
  return app.request('/reports/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'device_inventory', config: {}, previewRows: 5, reportId: REPORT_ID, ...body }),
  });
};
const usedScope = () => (vi.mocked(generateReport).mock.calls[0]![3] as { scope: SiteScopeV1 }).scope;

beforeEach(() => {
  vi.clearAllMocks();
  state.auth = {
    user: { id: USER_ID }, scope: 'partner', orgId: null, partnerId: 'p-1',
    accessibleOrgIds: [ORG_A, ORG_B], canAccessOrg: () => true,
  };
  state.authority = { ok: true, authority: authorityOf(everySite) };
  state.report = saved(sites(SITE_1));
});

describe('POST /reports/generate with reportId', () => {
  it('uses the stored sites, not the wider ones of the caller, and says they differ', async () => {
    const res = await post({});
    expect(res.status).toBe(200);
    expect(usedScope()).toEqual(sites(SITE_1));
    const args = vi.mocked(generateReport).mock.calls[0]!;
    expect((args[3] as { fingerprint: string }).fingerprint).toBe(siteScopeFingerprint(sites(SITE_1)));
    expect(await res.json()).toMatchObject({ storedScopeDiffers: true });
  });

  it('never goes beyond the sites of the caller', async () => {
    state.authority = { ok: true, authority: authorityOf(sites(SITE_1)) };
    state.report = saved(sites(SITE_1, SITE_2));
    const res = await post({});
    expect(usedScope()).toEqual(sites(SITE_1));
    expect(await res.json()).toMatchObject({ storedScopeDiffers: true });
  });

  it('says so when both are the same', async () => {
    state.report = saved(everySite);
    const res = await post({});
    expect(usedScope()).toEqual(everySite);
    expect(await res.json()).toMatchObject({ storedScopeDiffers: false });
  });

  it('takes the organization from the report', async () => {
    expect((await post({})).status).toBe(200);
    expect(vi.mocked(generateReport).mock.calls[0]![1]).toMatchObject({ orgId: ORG_A });
    expect(vi.mocked(writeRouteAudit).mock.calls[0]![1]).toMatchObject({
      orgId: ORG_A, details: { type: 'device_inventory', preview: true, reportId: REPORT_ID },
    });
  });

  it.each([
    ['a report that the caller cannot open', () => { state.report = null; }, {}, 404],
    ['no site in common', () => { state.authority = { ok: true, authority: authorityOf(sites(SITE_2)) }; }, {}, 403],
    ['a report of another type', () => {}, { type: 'performance' }, 400],
    ['another organization than the one of the report', () => {}, { orgId: ORG_B }, 400],
    ['a full report', () => {}, { previewRows: undefined }, 400],
    ['a report that is not run on request', () => {
      state.report = saved(everySite, { executionScopePrincipalKind: 'system', executionScopeUserId: null });
    }, {}, 409],
  ])('refuses %s before generation', async (_name, arrange, body, status) => {
    arrange();
    const res = await post(body);
    expect(res.status).toBe(status);
    expect(generateReport).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('a request without reportId looks up no report and says nothing about a stored scope', async () => {
    const res = await post({ reportId: undefined, orgId: ORG_A });
    expect(getReportWithOrgCheck).not.toHaveBeenCalled();
    expect(await res.json()).not.toHaveProperty('storedScopeDiffers');
  });
});
