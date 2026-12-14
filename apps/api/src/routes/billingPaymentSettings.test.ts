import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// Route-level read gate for GET /partner/billing/payment-settings. The auth
// mock grants exactly the permissions in `m.granted`, so a test can show which
// grants open the read and which do not.
const m = vi.hoisted(() => ({
  granted: new Set<string>(),
  // The real gate throws an HTTPException on a missing grant; the default mock answers with a Response.
  throwOnDenial: false,
  view: vi.fn(),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', {
      scope: 'partner', partnerId: '11111111-1111-4111-8111-111111111111', orgId: null,
      user: { id: 'user-1' }, token: { mfa: true }, principal: { kind: 'user_session' },
      canAccessOrg: () => true,
    });
    await next();
  },
  requireScope: () => async (_c: any, next: any) => next(),
  requireInteractiveSession: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next(),
  requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
    if (m.granted.has(`${resource}:${action}`)) return next();
    if (m.throwOnDenial) {
      const { HTTPException } = await import('hono/http-exception');
      throw new HTTPException(403, { message: 'Permission denied' });
    }
    return c.json({ error: 'Permission denied' }, 403);
  },
}));
// The org routes look up the organization's partner; every org belongs to the caller's partner here.
vi.mock('../db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ partnerId: '11111111-1111-4111-8111-111111111111' }] }) }) }),
} }));
vi.mock('../services/autopay/paymentSettingsView', () => ({
  paymentSettingsView: (...args: unknown[]) => m.view(...args),
  feeAuthorizationGaps: vi.fn(async () => []),
}));
vi.mock('../services/autopay/billingPaymentSettings', () => ({
  orgPaymentSettingsChanges: vi.fn(), resolveBillingPaymentSettings: vi.fn(),
  updatePartnerPaymentSettings: vi.fn(), updateOrgPaymentSettings: vi.fn(),
}));
vi.mock('../services/autopay/autopayGate', () => ({ isAutopayEnabledForPartner: vi.fn(async () => false) }));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/auditOrgResolver', () => ({ resolveAuditOrgIdForPartner: vi.fn(async () => null) }));
vi.mock('./billingStepUp', () => ({ requireBillingStepUp: vi.fn(async () => undefined) }));

import { billingPaymentSettingsRoutes } from './billingPaymentSettings';
import { permissionGateLabel } from '../middleware/permissionGate';

const app = new Hono().route('/', billingPaymentSettingsRoutes);
const get = () => app.request('/partner/billing/payment-settings');

beforeEach(() => {
  m.granted = new Set();
  m.throwOnDenial = false;
  m.view.mockReset().mockResolvedValue({ autopayEnabled: false, effective: {}, inherited: {}, values: {} });
});

describe('GET /partner/billing/payment-settings read permission', () => {
  it('tags its any-of read gate as a permission gate naming both grants', () => {
    const labels = billingPaymentSettingsRoutes.routes
      .filter((r) => r.method === 'GET' && r.path === '/partner/billing/payment-settings')
      .map((r) => permissionGateLabel(r.handler))
      .filter((label): label is string => label !== undefined);
    expect(labels).toEqual(['invoices:read|billing:manage']);
  });

  it('refuses a partner user who holds no billing permission, without reading the settings', async () => {
    m.granted = new Set(['organizations:read', 'devices:read', 'tickets:read']);
    const res = await get();
    expect(res.status).toBe(403);
    expect(m.view).not.toHaveBeenCalled();
  });

  it('serves a user who can read invoices (billing staff)', async () => {
    m.granted = new Set(['invoices:read']);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ autopayEnabled: false });
    expect(m.view).toHaveBeenCalledOnce();
  });

  it('serves a user who can manage billing', async () => {
    m.granted = new Set(['billing:manage']);
    expect((await get()).status).toBe(200);
  });

  it('works with gates that throw on a missing grant', async () => {
    m.throwOnDenial = true;
    m.granted = new Set(['billing:manage']);
    expect((await get()).status).toBe(200);
    m.granted = new Set(['tickets:read']);
    expect((await get()).status).toBe(403);
    expect(m.view).toHaveBeenCalledOnce();
  });
});

describe('GET /orgs/:orgId/billing/payment-settings read permission', () => {
  const ORG_ID = '22222222-2222-4222-8222-222222222222';
  const getOrg = () => app.request(`/orgs/${ORG_ID}/billing/payment-settings`);

  it('refuses an organization reader who holds no billing permission, without reading the settings', async () => {
    m.granted = new Set(['organizations:read', 'devices:read', 'tickets:read']);
    const res = await getOrg();
    expect(res.status).toBe(403);
    expect(m.view).not.toHaveBeenCalled();
  });

  it('tags the org read with the same any-of billing gate as the partner read', () => {
    const labels = billingPaymentSettingsRoutes.routes
      .filter((r) => r.method === 'GET' && r.path === '/orgs/:orgId/billing/payment-settings')
      .map((r) => permissionGateLabel(r.handler))
      .filter((label): label is string => label !== undefined);
    expect(labels).toContain('invoices:read|billing:manage');
  });

  it('serves an organization reader who also holds a billing grant', async () => {
    for (const grant of ['invoices:read', 'billing:manage']) {
      m.view.mockClear();
      m.granted = new Set(['organizations:read', grant]);
      expect((await getOrg()).status).toBe(200);
      expect(m.view).toHaveBeenCalledOnce();
    }
  });

  it('still requires organization read access alongside a billing grant', async () => {
    m.granted = new Set(['invoices:read']);
    expect((await getOrg()).status).toBe(403);
    expect(m.view).not.toHaveBeenCalled();
  });
});
