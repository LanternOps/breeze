import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const onPortalFlagsChanged = vi.hoisted(() => vi.fn());

vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
vi.mock('../services/portal/portalFlags', async () => {
  const actual = await vi.importActual<
    typeof import('../services/portal/portalFlags')
  >('../services/portal/portalFlags');

  return {
    ...actual,
    onPortalFlagsChanged
  };
});

const { authRef, dbSelectResult, dbUpsertReturning, auditSpy } = vi.hoisted(() => ({
  authRef: {
    current: {
      scope: 'partner' as string,
      user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
      partnerId: 'p-1' as string | null,
      orgId: null as string | null,
      accessibleOrgIds: null as string[] | null,
      orgCondition: () => undefined,
      canAccessOrg: (_id: string) => true as boolean
    }
  },
  dbSelectResult: vi.fn(),
  dbUpsertReturning: vi.fn(),
  auditSpy: vi.fn()
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn(async (c: any, next: any) => {
    if (!authRef.current) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    c.set('auth', authRef.current);
    await next();
  }),
  requireScope: () => async (c: any, next: any) => {
    if (!c.get('auth')) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    await next();
  },
  requirePermission: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next()
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => dbSelectResult())
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        onConflictDoUpdate: vi.fn(() => ({
          returning: vi.fn(() => dbUpsertReturning())
        }))
      }))
    }))
  }
}));

vi.mock('../db/schema', () => ({
  portalBranding: {
    orgId: 'orgId',
    enableTickets: 'enableTickets',
    enableAssetCheckout: 'enableAssetCheckout',
    enableDevices: 'enableDevices',
    enableSelfService: 'enableSelfService',
    enablePasswordReset: 'enablePasswordReset',
    enableDashboard: 'enableDashboard',
    enableSecurity: 'enableSecurity',
    enableBackups: 'enableBackups',
    enableReports: 'enableReports',
    enableSupportUsage: 'enableSupportUsage',
    enableService: 'enableService',
    enableDocuments: 'enableDocuments',
    enableLifecycle: 'enableLifecycle',
    enableHardwareHealth: 'enableHardwareHealth',
    enableHardwareInventory: 'enableHardwareInventory',
    enablePerformanceMetrics: 'enablePerformanceMetrics',
    enableSoftwareInventory: 'enableSoftwareInventory',
    enableNetworkVisibility: 'enableNetworkVisibility',
    enableHourBlock: 'enableHourBlock',
    enablePatchDetail: 'enablePatchDetail',
    enableVulnerabilityDetail: 'enableVulnerabilityDetail',
    enablePhysicalPlacement: 'enablePhysicalPlacement',
    enableEdrVisibility: 'enableEdrVisibility',
    enableTrustPageEditing: 'enableTrustPageEditing',
    chromeAccent: 'chromeAccent',
    supportEmail: 'supportEmail',
    supportPhone: 'supportPhone',
    welcomeMessage: 'welcomeMessage',
    footerText: 'footerText',
    logoUrl: 'logoUrl',
    primaryColor: 'primaryColor',
    secondaryColor: 'secondaryColor',
    customCss: 'customCss',
    updatedAt: 'updatedAt'
  },
  organizations: { id: 'id', partnerId: 'partnerId', deletedAt: 'deletedAt' },
  partners: { id: 'id', invoiceFooter: 'invoiceFooter', settings: 'settings' }
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: (...args: unknown[]) => auditSpy(...args)
}));

import { authMiddleware } from '../middleware/auth';
import { registerOrgPortalSettingsRoutes } from './orgPortalSettings';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
const QUICK_SUPPORT_REFUSAL = {
  error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
  code: 'ORG_PROTECTED',
} as const;

const ORG_ID = '7c0a1f7e-1111-4222-8333-444455556666';

const FULL_ROW = {
  id: 'row-1',
  orgId: ORG_ID,
  enableTickets: false,
  enableAssetCheckout: true,
  enableDevices: false,
  enableSelfService: true,
  enablePasswordReset: true,
  enableDashboard: false,
  enableSecurity: false,
  enableBackups: false,
  enableReports: false,
  enableSupportUsage: false,
  enableService: false,
  enableDocuments: false,
  enableLifecycle: false,
  enableHardwareHealth: false,
  enableHardwareInventory: false,
  enablePerformanceMetrics: false,
  enableSoftwareInventory: false,
  enableNetworkVisibility: false,
  enableEdrVisibility: false,
  chromeAccent: 'navy',
  supportEmail: 'help@msp.example',
  supportPhone: null,
  welcomeMessage: 'Welcome',
  footerText: null,
  logoUrl: 'https://x/logo.png',
  primaryColor: '#c2410c',
  secondaryColor: '#0b1b2d',
  customCss: 'body{}',
  // Read-only columns that must never leak into the response payload:
  customDomain: 'portal.customer.example',
  faviconUrl: 'https://x/favicon.ico'
};

const DEFAULT_AUTH = {
  scope: 'partner' as string,
  user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
  partnerId: 'p-1' as string | null,
  orgId: null as string | null,
  accessibleOrgIds: null as string[] | null,
  orgCondition: () => undefined,
  canAccessOrg: (_id: string) => true as boolean
};

function makeApp() {
  const app = new Hono();
  app.use('*', authMiddleware as any);
  registerOrgPortalSettingsRoutes(app);
  return app;
}

function resetAuth(overrides: Partial<typeof DEFAULT_AUTH> = {}) {
  authRef.current = { ...DEFAULT_AUTH, ...overrides } as typeof authRef.current;
}

describe('GET /organizations/:id/portal-settings', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('returns the managed subset when a row exists (never customDomain or favicon)', async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }]) // org existence check
      .mockResolvedValueOnce([FULL_ROW])       // portal_branding row
      .mockResolvedValueOnce([{ name: 'Acme IT', invoiceFooter: 'Partner footer', settings: { contact: { phone: '123', email: 'office@example.test', supportEmail: 'support@example.test' }, branding: { logoUrl: 'https://x/partner.png', primaryColor: '#0ea5e9', secondaryColor: '#123456' } } }]); // partner defaults
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      orgId: ORG_ID,
      enableTickets: false,
      enableAssetCheckout: true,
      enableDevices: false,
      enableSelfService: true,
      enablePasswordReset: true,
      enableDashboard: false,
      enableSecurity: false,
      enableBackups: false,
      enableReports: false,
      enableSupportUsage: false,
      enableService: false,
      enableDocuments: false,
      enableLifecycle: false,
      enableHardwareHealth: false,
      enableHardwareInventory: false,
      enablePerformanceMetrics: false,
      enableSoftwareInventory: false,
      enableNetworkVisibility: false,
      enableEdrVisibility: false,
      chromeAccent: 'navy',
      supportEmail: 'help@msp.example',
      supportPhone: null,
      welcomeMessage: 'Welcome',
      footerText: null,
      logoUrl: 'https://x/logo.png',
      primaryColor: '#c2410c',
      secondaryColor: '#0b1b2d',
      customCss: 'body{}',
      partnerName: 'Acme IT',
      partnerSupportPhone: null,
      partnerSupportEmail: 'support@example.test',
      partnerInvoiceFooter: 'Partner footer',
      partnerLogoUrl: 'https://x/partner.png',
      partnerPrimaryColor: '#0ea5e9',
      partnerSecondaryColor: '#123456'
    });
    expect(JSON.stringify(body)).not.toContain('customDomain');
    expect(JSON.stringify(body)).not.toContain('favicon');
  });

  it('returns schema defaults when no row exists', async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ invoiceFooter: null }]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      orgId: ORG_ID,
      enableTickets: true,
      enableAssetCheckout: false, // parked — the portal has no checkout UI yet
      enableDevices: false,
      enableSelfService: true,
      enablePasswordReset: true,
      enableDashboard: false,
      enableSecurity: false,
      enableBackups: false,
      enableReports: false,
      enableSupportUsage: false,
      enableService: false,
      enableDocuments: false,
      enableLifecycle: false,
      enableHardwareHealth: false,
      enableHardwareInventory: false,
      enablePerformanceMetrics: false,
      enableSoftwareInventory: false,
      enableNetworkVisibility: false,
      enableNetworkAlerts: false,
      enableHourBlock: false,
      enablePatchDetail: false,
      enableVulnerabilityDetail: false,
      enablePhysicalPlacement: false,
      enableEdrVisibility: false,
      enableTrustPageEditing: false,
      chromeAccent: null,
      supportEmail: null,
      supportPhone: null,
      welcomeMessage: null,
      footerText: null,
      logoUrl: null,
      primaryColor: null,
      secondaryColor: null,
      customCss: null,
      partnerName: null,
      partnerSupportPhone: null,
      partnerSupportEmail: null,
      partnerInvoiceFooter: null,
      partnerLogoUrl: null,
      partnerPrimaryColor: null,
      partnerSecondaryColor: null
    });
  });

  // #7510 (settings rule 4): the org "Footer text" is the org override of the
  // partner's document footer, so the editor needs the inherited partner value
  // to show beside a blank field. Read-only — never part of the PATCH schema.
  it("reports the partner's invoice footer as the inherited document footer", async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ ...FULL_ROW, footerText: null }])
      .mockResolvedValueOnce([{ invoiceFooter: 'Thanks for your business' }]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(200);
    expect((await res.json()).data.partnerInvoiceFooter).toBe('Thanks for your business');
  });

  // #9962 (settings rules 4 + 5): the org Branding "Primary color" is the org
  // override of the partner's Branding colour on quotes/invoices. The editor
  // shows the inherited partner value beside a blank field, resolved by the
  // same partnerDocumentBrand the document renderers use.
  it("reports the partner's Branding colour as the inherited document accent", async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ ...FULL_ROW, primaryColor: null }])
      .mockResolvedValueOnce([{ invoiceFooter: null, settings: { branding: { primaryColor: '#7c3aed' } } }]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.primaryColor).toBeNull();
    expect(data.partnerPrimaryColor).toBe('#7c3aed');
  });

  // #9673 (settings rule 4): the same inherited read for the logo + secondary colour.
  it("reports the partner's Branding logo and secondary colour as the inherited values", async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ ...FULL_ROW, logoUrl: null, secondaryColor: null }])
      .mockResolvedValueOnce([{ invoiceFooter: null, settings: { branding: { logoUrl: 'https://x/partner.png', secondaryColor: '#7c3aed' } } }]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    const data = (await res.json()).data;
    expect(data.logoUrl).toBeNull();
    expect(data.secondaryColor).toBeNull();
    expect(data.partnerLogoUrl).toBe('https://x/partner.png');
    expect(data.partnerSecondaryColor).toBe('#7c3aed');
  });

  it('reports no inherited logo when the partner value is one the renderers refuse', async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([FULL_ROW])
      .mockResolvedValueOnce([{ invoiceFooter: null, settings: { branding: { logoUrl: 'http://insecure.example.com/l.png' } } }]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect((await res.json()).data.partnerLogoUrl).toBeNull();
  });

  it('reports no inherited colour when the partner value is not a hex colour (renderers ignore it too)', async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([FULL_ROW])
      .mockResolvedValueOnce([{ invoiceFooter: null, settings: { branding: { primaryColor: 'red' } } }]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect((await res.json()).data.partnerPrimaryColor).toBeNull();
  });

  it('reports null when the partner row is not visible', async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([FULL_ROW])
      .mockResolvedValueOnce([]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.partnerInvoiceFooter).toBeNull();
    expect(data.partnerPrimaryColor).toBeNull();
  });

  it('returns false defaults for every visibility flag', async () => {
    dbSelectResult
      .mockResolvedValueOnce([{ id: ORG_ID, partnerId: 'p-1' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const response = await makeApp().request(
      `/organizations/${ORG_ID}/portal-settings`
    );

    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      enableDashboard: false,
      enableSecurity: false,
      enableBackups: false,
      enableReports: false,
      enableSupportUsage: false,
      enableNetworkVisibility: false
    });
  });

  it('404 when the org does not exist (or is soft-deleted)', async () => {
    dbSelectResult.mockResolvedValueOnce([]);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(404);
  });

  it('404 when partner scope cannot access the org', async () => {
    resetAuth({ canAccessOrg: () => false });
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error', 'Organization not found');
  });

  it('401 when unauthenticated', async () => {
    authRef.current = null as unknown as typeof authRef.current;
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`);
    expect(res.status).toBe(401);
  });
});

describe('PATCH /organizations/:id/portal-settings', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  const patch = (body: unknown) =>
    makeApp().request(`/organizations/${ORG_ID}/portal-settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

  it('persists the independent Devices visibility flag', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enableDevices: true, enableSelfService: false }]);
    const res = await patch({ enableDevices: true, enableSelfService: false });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ enableDevices: true, enableSelfService: false });
    const { db } = await import('../db');
    const values = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(values).toMatchObject({ orgId: ORG_ID, enableDevices: true, enableSelfService: false });
    const returning = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.results[0]?.value.returning;
    expect(returning.mock.calls[0]?.[0]).toHaveProperty('enableDevices', 'enableDevices');
  });

  it('persists the Support hours flag without treating it as a visibility flag', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enableHourBlock: true }]);

    const res = await patch({ enableHourBlock: true });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ enableHourBlock: true });

    const { db } = await import('../db');
    const values = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(values).toMatchObject({ orgId: ORG_ID, enableHourBlock: true });
    const returning = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.results[0]?.value.returning;
    expect(returning.mock.calls[0]?.[0]).toHaveProperty('enableHourBlock', 'enableHourBlock');
    expect(auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: expect.objectContaining({ changedFields: ['enableHourBlock'] }) }),
    );
  });

  it('persists the strict EDR visibility flag and treats it as a visibility flag (Enable all)', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enableEdrVisibility: true }]);

    const res = await patch({ enableEdrVisibility: true });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ enableEdrVisibility: true });

    const { db } = await import('../db');
    const values = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(values).toMatchObject({ orgId: ORG_ID, enableEdrVisibility: true });
    const returning = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.results[0]?.value.returning;
    expect(returning.mock.calls[0]?.[0]).toHaveProperty('enableEdrVisibility', 'enableEdrVisibility');
    expect(onPortalFlagsChanged).toHaveBeenCalledWith(
      expect.objectContaining({ requested: { enableEdrVisibility: true } }),
    );
  });

  it('persists the trust-page editing permission flag without treating it as a visibility flag (Trust Center W3d)', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enableTrustPageEditing: true }]);

    const res = await patch({ enableTrustPageEditing: true });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ enableTrustPageEditing: true });

    const { db } = await import('../db');
    const values = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(values).toMatchObject({ orgId: ORG_ID, enableTrustPageEditing: true });
    const returning = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.results[0]?.value.returning;
    expect(returning.mock.calls[0]?.[0]).toHaveProperty('enableTrustPageEditing', 'enableTrustPageEditing');
    expect(onPortalFlagsChanged).not.toHaveBeenCalled();
    expect(auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: expect.objectContaining({ changedFields: ['enableTrustPageEditing'] }) }),
    );
  });

  it('refuses the EDR visibility PATCH for a caller who cannot access the org (no write)', async () => {
    resetAuth({ canAccessOrg: () => false });

    const res = await patch({ enableEdrVisibility: true });

    expect(res.status).toBe(404);
    const { db } = await import('../db');
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('persists the sensitive vulnerability detail flag without treating it as a visibility flag', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enableVulnerabilityDetail: true }]);

    const res = await patch({ enableVulnerabilityDetail: true });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ enableVulnerabilityDetail: true });

    const { db } = await import('../db');
    const values = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(values).toMatchObject({ orgId: ORG_ID, enableVulnerabilityDetail: true });
    const returning = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.results[0]?.value.returning;
    expect(returning.mock.calls[0]?.[0]).toHaveProperty('enableVulnerabilityDetail', 'enableVulnerabilityDetail');
  });

  it('persists the sensitive physical placement flag without treating it as a visibility flag', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enablePhysicalPlacement: true }]);

    const res = await patch({ enablePhysicalPlacement: true });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ enablePhysicalPlacement: true });

    const { db } = await import('../db');
    const values = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(values).toMatchObject({ orgId: ORG_ID, enablePhysicalPlacement: true });
    const returning = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.results[0]?.value.returning;
    expect(returning.mock.calls[0]?.[0]).toHaveProperty('enablePhysicalPlacement', 'enablePhysicalPlacement');
  });

  it('persists the sensitive patch detail flag without treating it as a visibility flag', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enablePatchDetail: true }]);

    const res = await patch({ enablePatchDetail: true });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ enablePatchDetail: true });

    const { db } = await import('../db');
    const values = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(values).toMatchObject({ orgId: ORG_ID, enablePatchDetail: true });
    const returning = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.results[0]?.value.returning;
    expect(returning.mock.calls[0]?.[0]).toHaveProperty('enablePatchDetail', 'enablePatchDetail');
  });

  it('still rejects an unknown portal setting (strict schema)', async () => {
    expect((await patch({ enableHourBlockz: true })).status).toBe(400);
  });

  it('rejects partnerInvoiceFooter — the inherited value is read-only here (#7510)', async () => {
    expect((await patch({ partnerInvoiceFooter: 'x' })).status).toBe(400);
  });

  it('rejects partnerPrimaryColor — the inherited value is read-only here (#9962)', async () => {
    expect((await patch({ partnerPrimaryColor: '#000000' })).status).toBe(400);
  });

  it('persists the org primaryColor override of the partner document accent (#9962)', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, primaryColor: '#0f766e' }]);
    const res = await patch({ primaryColor: '#0f766e' });
    expect(res.status).toBe(200);
    expect((await res.json()).data.primaryColor).toBe('#0f766e');

    const { db } = await import('../db');
    const valuesArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(valuesArg.primaryColor).toBe('#0f766e');
    const conflictArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.calls[0]?.[0];
    expect(conflictArg.set.primaryColor).toBe('#0f766e');
  });

  it('a PATCH without primaryColor leaves the stored colour untouched (#9962)', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([FULL_ROW]);
    const res = await patch({ customCss: null });
    expect(res.status).toBe(200);

    const { db } = await import('../db');
    const valuesArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect('primaryColor' in valuesArg).toBe(false);
    const conflictArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.calls[0]?.[0];
    expect('primaryColor' in conflictArg.set).toBe(false);
  });

  it('accepts null to clear primaryColor back to the partner colour (#9962)', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, primaryColor: null }]);
    const res = await patch({ primaryColor: null });
    expect(res.status).toBe(200);
    expect((await res.json()).data.primaryColor).toBeNull();
  });

  it('persists the org logo and secondary colour overrides (#9673)', async () => {
    const logoUrl = 'data:image/png;base64,iVBORw0KGgo=';
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, logoUrl, secondaryColor: '#0f766e' }]);
    const res = await patch({ logoUrl, secondaryColor: '#0f766e' });
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.logoUrl).toBe(logoUrl);
    expect(data.secondaryColor).toBe('#0f766e');

    const { db } = await import('../db');
    const conflictArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.calls[0]?.[0];
    expect(conflictArg.set.logoUrl).toBe(logoUrl);
    expect(conflictArg.set.secondaryColor).toBe('#0f766e');
  });

  it('a PATCH without a logo leaves the stored logo untouched (#9673)', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([FULL_ROW]);
    await patch({ customCss: null });

    const { db } = await import('../db');
    const conflictArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.calls[0]?.[0];
    expect('logoUrl' in conflictArg.set).toBe(false);
    expect('secondaryColor' in conflictArg.set).toBe(false);
  });

  it('accepts null to clear the logo and secondary colour back to the partner values (#9673)', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, logoUrl: null, secondaryColor: null }]);
    const res = await patch({ logoUrl: null, secondaryColor: null });
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.logoUrl).toBeNull();
    expect(data.secondaryColor).toBeNull();
  });

  it('400 on a logoUrl a customer browser must not load, with no write (#9673)', async () => {
    const res = await patch({ logoUrl: 'javascript:alert(1)' });
    expect(res.status).toBe(400);
    const { db } = await import('../db');
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('never writes the inherited partner values (#9673)', async () => {
    for (const body of [{ partnerLogoUrl: 'https://x/l.png' }, { partnerSecondaryColor: '#000000' }]) {
      expect((await patch(body)).status).toBe(400);
    }
    const { db } = await import('../db');
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('the audit record names the changed fields, never the logo itself (#9673)', async () => {
    const logoUrl = 'data:image/png;base64,iVBORw0KGgo=';
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, logoUrl }]);
    await patch({ logoUrl });
    const audit = auditSpy.mock.calls.at(-1)?.[1] as { details: { changedFields: string[] } };
    expect(audit.details.changedFields).toEqual(['logoUrl']);
    expect(JSON.stringify(audit)).not.toContain('iVBORw0KGgo');
  });

  it('400 on a primaryColor that is not a hex colour, with no write (#9962)', async () => {
    const res = await patch({ primaryColor: 'red;}body{display:none' });
    expect(res.status).toBe(400);
    const { db } = await import('../db');
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('upserts and returns the managed subset', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, enableTickets: true }]);
    const res = await patch({ enableTickets: true, supportEmail: 'help@msp.example' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.enableTickets).toBe(true);
    expect(body.data.orgId).toBe(ORG_ID);

    const { db } = await import('../db');
    const valuesArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(valuesArg.orgId).toBe(ORG_ID);
    expect(valuesArg.enableTickets).toBe(true);
    const conflictArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.results[0]?.value
      .onConflictDoUpdate.mock.calls[0]?.[0];
    expect(conflictArg.set.enableTickets).toBe(true);
    expect(conflictArg.set.updatedAt).toBeInstanceOf(Date);
  });

  it('writes an audit event', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([FULL_ROW]);
    const res = await patch({ enableTickets: false });
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const event = auditSpy.mock.calls[0]?.[1];
    expect(event.action).toBe('organization.portal_settings.update');
    expect(event.orgId).toBe(ORG_ID);
    expect(event.details.changedFields).toEqual(['enableTickets']);
  });

  it('400 on an empty body (no-op)', async () => {
    const res = await patch({});
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error', 'No updates provided');
  });

  it('400 on unknown keys (visual branding not writable)', async () => {
    expect((await patch({ customDomain: 'evil.example' })).status).toBe(400);
  });

  it('400 on invalid email', async () => {
    expect((await patch({ supportEmail: 'nope' })).status).toBe(400);
  });

  it('persists a valid chromeAccent key', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, chromeAccent: 'plum' }]);
    const res = await patch({ chromeAccent: 'plum' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.chromeAccent).toBe('plum');

    const { db } = await import('../db');
    const valuesArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
    expect(valuesArg.chromeAccent).toBe('plum');
  });

  it('accepts null to clear chromeAccent back to the default', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, chromeAccent: null }]);
    const res = await patch({ chromeAccent: null });
    expect(res.status).toBe(200);
    expect((await res.json()).data.chromeAccent).toBeNull();
  });

  it('400 on an unknown chromeAccent key', async () => {
    const res = await patch({ chromeAccent: 'cobalt' });
    expect(res.status).toBe(400);
  });

  it('404 when partner scope cannot access the org', async () => {
    resetAuth({ canAccessOrg: () => false });
    const res = await patch({ enableTickets: false });
    expect(res.status).toBe(404);
  });

  it('404 when the org does not exist', async () => {
    dbSelectResult.mockResolvedValueOnce([]);
    const res = await patch({ enableTickets: false });
    expect(res.status).toBe(404);
  });

  it('persists visibility flags and invokes the W09 seam', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([{
      ...FULL_ROW,
      enableDashboard: true,
      enableReports: true,
      enableService: true,
      enableDocuments: false,
      enableLifecycle: true,
      enableHardwareHealth: true,
      enableHardwareInventory: true,
      enablePerformanceMetrics: true,
      enableSoftwareInventory: true,
      enableNetworkVisibility: true
    }]);

    const res = await patch({
      enableDashboard: true,
      enableReports: true,
      enableService: true,
      enableLifecycle: true,
      enableHardwareHealth: true,
      enableHardwareInventory: true,
      enablePerformanceMetrics: true,
      enableSoftwareInventory: true,
      enableNetworkVisibility: true
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({
      enableDashboard: true,
      enableSecurity: false,
      enableBackups: false,
      enableReports: true,
      enableSupportUsage: false,
      enableService: true,
      enableDocuments: false,
      enableLifecycle: true,
      enableHardwareHealth: true,
      enableHardwareInventory: true,
      enablePerformanceMetrics: true,
      enableSoftwareInventory: true,
      enableNetworkVisibility: true
    });
    expect(onPortalFlagsChanged).toHaveBeenCalledWith({
      orgId: ORG_ID,
      createdBy: 'u-1',
      requested: {
        enableDashboard: true,
        enableReports: true,
        enableService: true,
        enableLifecycle: true,
        enableHardwareHealth: true,
        enableHardwareInventory: true,
        enablePerformanceMetrics: true,
        enableSoftwareInventory: true,
        enableNetworkVisibility: true
      },
      current: {
        enableDashboard: true,
        enableSecurity: false,
        enableBackups: false,
        enableReports: true,
        enableSupportUsage: false,
        enableService: true,
        enableDocuments: false,
        enableLifecycle: true,
        enableHardwareHealth: true,
        enableHardwareInventory: true,
        enablePerformanceMetrics: true,
        enableSoftwareInventory: true,
        enableNetworkVisibility: true,
        enableEdrVisibility: false
      }
    });
  });

  it('does not invoke the visibility seam for unrelated settings', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    dbUpsertReturning.mockResolvedValue([FULL_ROW]);

    await patch({ supportEmail: 'support@example.test' });

    expect(onPortalFlagsChanged).not.toHaveBeenCalled();
  });

  describe('customCss (#5952)', () => {
    it('accepts and persists safe custom CSS', async () => {
      dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
      dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, customCss: '.portal-header { color: red; }' }]);

      const res = await patch({ customCss: '.portal-header { color: red; }' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.customCss).toBe('.portal-header { color: red; }');

      const { db } = await import('../db');
      const valuesArg = vi.mocked(db.insert).mock.results[0]?.value.values.mock.calls[0]?.[0];
      expect(valuesArg.customCss).toBe('.portal-header { color: red; }');
    });

    it('accepts null to clear custom CSS', async () => {
      dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
      dbUpsertReturning.mockResolvedValue([{ ...FULL_ROW, customCss: null }]);

      const res = await patch({ customCss: null });
      expect(res.status).toBe(200);
    });

    it('rejects @import', async () => {
      const res = await patch({ customCss: '@import url("evil.css");' });
      expect(res.status).toBe(400);
    });

    it('rejects expression()', async () => {
      const res = await patch({ customCss: 'body { width: expression(alert(1)); }' });
      expect(res.status).toBe(400);
    });

    it('rejects behavior:', async () => {
      const res = await patch({ customCss: 'body { behavior: url(evil.htc); }' });
      expect(res.status).toBe(400);
    });

    it('rejects -moz-binding', async () => {
      const res = await patch({ customCss: 'body { -moz-binding: url("evil.xml#x"); }' });
      expect(res.status).toBe(400);
    });

    it('rejects url() with a non-https/data scheme', async () => {
      expect((await patch({ customCss: 'body { background: url(http://evil.example/x.png); }' })).status).toBe(400);
      expect((await patch({ customCss: 'body { background: url(javascript:alert(1)); }' })).status).toBe(400);
      expect((await patch({ customCss: 'body { background: url(//evil.example/x.png); }' })).status).toBe(400);
      expect((await patch({ customCss: 'body { background: url(/local/x.png); }' })).status).toBe(400);
    });

    it('accepts url() with https: and data: schemes', async () => {
      dbSelectResult.mockResolvedValue([{ id: ORG_ID }]);
      dbUpsertReturning.mockResolvedValue([FULL_ROW]);

      expect((await patch({ customCss: 'body { background: url(https://cdn.example/x.png); }' })).status).toBe(200);
      expect((await patch({ customCss: "body { background: url(data:image/png;base64,AAAA); }" })).status).toBe(200);
    });

    it('rejects custom CSS over the 65536-char cap', async () => {
      const res = await patch({ customCss: 'a'.repeat(65_537) });
      expect(res.status).toBe(400);
    });

    it('accepts custom CSS at exactly the cap', async () => {
      dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
      dbUpsertReturning.mockResolvedValue([FULL_ROW]);
      const css = '.a{}'.repeat(16_384); // 65536 chars exactly
      expect(css).toHaveLength(65_536);
      const res = await patch({ customCss: css });
      expect(res.status).toBe(200);
    });
  });
});

describe('the partner\'s Quick Support org', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('refuses a portal settings change on it', async () => {
    dbSelectResult.mockResolvedValueOnce([{ id: ORG_ID }]);
    vi.mocked(managedOrgRefusal).mockResolvedValueOnce(QUICK_SUPPORT_REFUSAL);
    const res = await makeApp().request(`/organizations/${ORG_ID}/portal-settings`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enableDevices: true }),
    });
    expect(res.status).toBe(409);
    expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_ID);
    const { db } = await import('../db');
    expect(db.insert).not.toHaveBeenCalled();
  });
});
