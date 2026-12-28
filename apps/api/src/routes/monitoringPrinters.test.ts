import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const MY_SITE = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_SITE = 'bbbbbbbb-0000-4000-8000-000000000002';

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    const allowedSiteIds = c.req.header('x-restrict-site')
      ?.split(',')
      .map((id: string) => id.trim())
      .filter(Boolean);
    const scope = c.req.header('x-scope') ?? 'organization';
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope,
      orgId: scope === 'organization' ? ORG_ID : null,
      accessibleOrgIds: scope === 'system' ? null : [ORG_ID],
      canAccessOrg: (id: string) => scope === 'system' || id === ORG_ID,
      orgCondition: scope === 'system' ? () => undefined : vi.fn(() => ({ org: ORG_ID })),
    });
    if (allowedSiteIds) c.set('permissions', { allowedSiteIds });
    if (c.req.header('x-null-sites')) c.set('permissions', { allowedSiteIds: null });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
  },
  canAccessSite: (perms: any, siteId: string) =>
    !perms?.allowedSiteIds || perms.allowedSiteIds.includes(siteId),
}));

vi.mock('../services/networkPrinterFleet', () => ({
  PRINTER_FLEET_MAX_ROWS: 2000,
  PrinterUsageRangeTooLargeError: class PrinterUsageRangeTooLargeError extends Error {},
  loadPrinterFleet: vi.fn(async () => ({
    generatedAt: '2026-12-03T00:00:00.000Z',
    truncated: false,
    summary: { monitored: 0, low: 0, critical: 0, runsOutSoon: 0, notReporting: 0, notMonitored: 0 },
    printers: [],
  })),
  loadPrinterUsage: vi.fn(async (_scope: unknown, range: { from: string; to: string }) => ({
    range: { ...range, days: 1 },
    truncated: false,
    orgs: [],
  })),
}));

import { monitoringPrintersRoutes } from './monitoringPrinters';
import { loadPrinterFleet, loadPrinterUsage, PrinterUsageRangeTooLargeError } from '../services/networkPrinterFleet';

const app = new Hono().route('/', monitoringPrintersRoutes);

describe('GET /printers', () => {
  beforeEach(() => {
    vi.mocked(loadPrinterFleet).mockClear();
    vi.mocked(loadPrinterUsage).mockClear();
  });

  it('returns 400 for system scope with no orgId', async () => {
    const res = await app.request('/printers', { headers: { 'x-scope': 'system' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'orgId is required for system scope' });
    expect(loadPrinterFleet).not.toHaveBeenCalled();
  });

  it('returns 400 for system scope with no orgId on usage too', async () => {
    const res = await app.request('/printers/usage?from=2026-11-01&to=2026-11-30', { headers: { 'x-scope': 'system' } });
    expect(res.status).toBe(400);
    expect(loadPrinterUsage).not.toHaveBeenCalled();
  });

  it('returns 403 for an orgId the caller cannot reach', async () => {
    const res = await app.request('/printers?orgId=22222222-2222-4222-8222-222222222222');
    expect(res.status).toBe(403);
    expect(loadPrinterFleet).not.toHaveBeenCalled();
  });

  it('returns 403 when a restricted user asks for another site', async () => {
    const res = await app.request('/printers?siteId=' + OTHER_SITE, { headers: { 'x-restrict-site': MY_SITE } });
    expect(res.status).toBe(403);
    expect(loadPrinterFleet).not.toHaveBeenCalled();
  });

  it('returns 403 on usage too when a restricted user asks for another site', async () => {
    const res = await app.request(`/printers/usage?siteId=${OTHER_SITE}&from=2026-11-01&to=2026-11-30`, {
      headers: { 'x-restrict-site': MY_SITE },
    });
    expect(res.status).toBe(403);
    expect(loadPrinterUsage).not.toHaveBeenCalled();
  });

  it('fails closed on a malformed (null) site allow-list instead of reading unrestricted', async () => {
    const fleetRes = await app.request('/printers', { headers: { 'x-null-sites': '1' } });
    expect(await fleetRes.json()).toMatchObject({ printers: [] });
    expect(loadPrinterFleet).not.toHaveBeenCalled();
    const usageRes = await app.request('/printers/usage?from=2026-11-01&to=2026-11-30', { headers: { 'x-null-sites': '1' } });
    expect(await usageRes.json()).toMatchObject({ orgs: [] });
    expect(loadPrinterUsage).not.toHaveBeenCalled();
  });

  it('returns an empty fleet for a restricted user with no sites', async () => {
    const res = await app.request('/printers', { headers: { 'x-restrict-site': '' } });
    expect(await res.json()).toMatchObject({ truncated: false, printers: [], summary: { monitored: 0, notMonitored: 0 } });
    expect(loadPrinterFleet).not.toHaveBeenCalled();
  });

  it('returns an empty usage report for a restricted user with no sites', async () => {
    const res = await app.request('/printers/usage?from=2026-11-01&to=2026-11-30', { headers: { 'x-restrict-site': '' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ range: { from: '2026-11-01', to: '2026-11-30', days: 30 }, truncated: false, orgs: [] });
    expect(loadPrinterUsage).not.toHaveBeenCalled();
  });

  it('passes the caller site restriction to the service when no siteId is sent', async () => {
    await app.request('/printers', { headers: { 'x-restrict-site': MY_SITE } });
    expect(vi.mocked(loadPrinterFleet).mock.calls[0]![0]).toMatchObject({ siteId: null, allowedSiteIds: [MY_SITE] });
  });

  it('passes the resolved org and site filters to the service', async () => {
    const res = await app.request(`/printers?orgId=${ORG_ID}&siteId=${MY_SITE}`);
    expect(res.status).toBe(200);
    const scope = vi.mocked(loadPrinterFleet).mock.calls[0]![0];
    expect(scope).toMatchObject({ orgId: ORG_ID, siteId: MY_SITE, allowedSiteIds: undefined });
    expect(typeof scope.orgCondition).toBe('function');
  });
});

describe('GET /printers/usage', () => {
  beforeEach(() => {
    vi.mocked(loadPrinterUsage).mockClear();
  });

  it.each([['2026-11-30', '2026-11-01'], ['2026-02-30', '2026-03-01'], ['2025-01-01', '2026-12-31'], ['11/01/2026', '2026-11-30']])(
    'rejects the usage range %s to %s', async (from, to) => {
      expect((await app.request(`/printers/usage?from=${from}&to=${to}`)).status).toBe(400);
    });

  it('rejects a missing range', async () => {
    expect((await app.request('/printers/usage')).status).toBe(400);
    expect(loadPrinterUsage).not.toHaveBeenCalled();
  });

  it('accepts a single-day usage range', async () => {
    expect((await app.request('/printers/usage?from=2026-11-30&to=2026-11-30')).status).toBe(200);
  });

  it('accepts a 366-day range and passes it through', async () => {
    const res = await app.request('/printers/usage?from=2025-12-01&to=2026-12-01');
    expect(res.status).toBe(200);
    expect(vi.mocked(loadPrinterUsage).mock.calls[0]![1]).toEqual({ from: '2025-12-01', to: '2026-12-01' });
  });

  it('maps a range too large for the scope to 400 rather than a partial page total', async () => {
    vi.mocked(loadPrinterUsage).mockRejectedValueOnce(new PrinterUsageRangeTooLargeError('too many rows'));
    const res = await app.request('/printers/usage?from=2026-01-01&to=2026-11-30');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Range too large for this scope. Narrow the organization, the site or the dates.',
    });
  });

  it('rejects a 367-day range', async () => {
    expect((await app.request('/printers/usage?from=2025-11-30&to=2026-12-01')).status).toBe(400);
  });
});
