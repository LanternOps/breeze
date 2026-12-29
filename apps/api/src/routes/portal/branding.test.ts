import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// DB mock: select().from().where().limit() resolves the next queued row set.
// Mirrors the single-slot pattern in featureFlags.test.ts — each test issues
// exactly one read (the authenticated org projection, or the public
// domain-lookup projection).
const { dbState } = vi.hoisted(() => ({
  dbState: {
    rows: [] as unknown[],
    where: undefined as unknown,
    // The projection object handed to select(). Response-body assertions cannot
    // discriminate here (the mock resolves `rows` verbatim regardless of what
    // was selected), so column coverage is asserted against this instead.
    selected: undefined as Record<string, unknown> | undefined,
  },
}));
vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'limit']) chain[m] = vi.fn(() => chain);
  chain.select = vi.fn((fields?: Record<string, unknown>) => {
    dbState.selected = fields;
    return chain;
  });
  chain.where = vi.fn((predicate: unknown) => {
    dbState.where = predicate;
    return chain;
  });
  (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve(dbState.rows).then(resolve);
  return {
    db: chain,
    runOutsideDbContext: <T>(fn: () => T): T => fn(),
    withSystemDbAccessContext: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
});

// Trust Center W3d: the per-user capability is decided by the editor gate (tested in featureFlags.test.ts and
// against Postgres in portalTrustPageEditing.integration.test.ts); here only its plumbing onto /branding.
const { capabilitiesMock } = vi.hoisted(() => ({ capabilitiesMock: vi.fn(async () => ({ canEditTrustPage: false })) }));
vi.mock('./featureFlags', () => ({ resolvePortalCapabilities: capabilitiesMock }));

// #9674: the partner's Custom CSS read is its own system-scope query (tested in
// portalCustomCss.test.ts); here only how /branding layers it with the org's.
const { partnerCssMock, partnerSettingsMock, partnerDegradedMock } = vi.hoisted(() => ({
  partnerCssMock: vi.fn(async (_orgId: string): Promise<string | null> => null),
  partnerSettingsMock: vi.fn((): unknown => null),
  partnerDegradedMock: vi.fn((): boolean => false),
}));
vi.mock('./portalCustomCss', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./portalCustomCss')>()),
  loadPartnerPortalDefaults: async (orgId: string) => ({
    customCss: await partnerCssMock(orgId),
    settings: partnerSettingsMock(),
    degraded: partnerDegradedMock(),
  }),
}));

import { brandingRoutes, resolvePortalHostOrgId } from './branding';

const ORG_ID = '22222222-2222-2222-2222-222222222222';

function buildAuthenticatedApp() {
  const a = new Hono();
  a.use('*', async (c, next) => {
    c.set('portalAuth', {
      user: { id: 'pu1', orgId: ORG_ID, email: 'c@example.test', name: 'Cust', contactId: null, receiveNotifications: true, status: 'active' },
      token: 't',
      authMethod: 'bearer',
      timezone: 'UTC',
    });
    await next();
  });
  a.route('/', brandingRoutes);
  return a;
}

const authenticatedApp = buildAuthenticatedApp();

// A partner CSS value set by one test must never leak into the next.
beforeEach(() => {
  partnerCssMock.mockReset();
  partnerCssMock.mockResolvedValue(null);
  partnerSettingsMock.mockReset();
  partnerSettingsMock.mockReturnValue(null);
  partnerDegradedMock.mockReset();
  partnerDegradedMock.mockReturnValue(false);
});

describe('GET /branding (authenticated)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
    dbState.where = undefined;
    dbState.selected = undefined;
  });

  it('returns all visibility flags for the authenticated org', async () => {
    dbState.rows = [{
      enableDashboard: true,
      enableSecurity: true,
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
      enableHourBlock: true,
      enablePatchDetail: true,
      enableVulnerabilityDetail: true,
      enablePhysicalPlacement: true,
      enableEdrVisibility: true,
    }];

    const response = await authenticatedApp.request('/branding');

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      branding: {
        enableDashboard: true,
        enableSecurity: true,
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
        enableHourBlock: true,
        enablePatchDetail: true,
        enableVulnerabilityDetail: true,
        enablePhysicalPlacement: true,
        enableEdrVisibility: true,
      },
    });

    const query = new PgDialect().sqlToQuery(dbState.where as SQL);
    expect(query.sql).toContain('"portal_branding"."org_id" = $1');
    expect(query.params).toEqual([ORG_ID]);

    // The mock returns `rows` verbatim, so the body assertion above proves
    // nothing about the SELECT. Assert the projection itself: every visibility
    // flag the portal gates on must be selected here, or the portal reads the
    // flag as undefined and the surface silently disappears.
    expect(Object.keys(dbState.selected ?? {})).toEqual(
      expect.arrayContaining([
        'enableDevices',
        'enableDashboard',
        'enableSecurity',
        'enableBackups',
        'enableReports',
        'enableSupportUsage',
        'enableService',
        'enableDocuments',
        'enableLifecycle',
        'enableHardwareHealth',
        'enableHardwareInventory',
        'enablePerformanceMetrics',
        'enableSoftwareInventory',
        'enableNetworkVisibility',
        'enableHourBlock',
        'enablePatchDetail',
        'enableVulnerabilityDetail',
        'enablePhysicalPlacement',
        'enableEdrVisibility',
      ]),
    );
  });

  it('returns chromeAccent for the authenticated org', async () => {
    dbState.rows = [{ chromeAccent: 'navy' }];

    const response = await authenticatedApp.request('/branding');

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ branding: { chromeAccent: 'navy' } });
    expect(Object.keys(dbState.selected ?? {})).toContain('chromeAccent');
  });

  it('returns 404 when the authenticated org has no portal_branding row (default state)', async () => {
    dbState.rows = [];

    const response = await authenticatedApp.request('/branding');

    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body).not.toHaveProperty('branding');
    expect(body).not.toHaveProperty('enableDashboard');
    expect(body).not.toHaveProperty('enableSecurity');
    expect(body).not.toHaveProperty('enableBackups');
    expect(body).not.toHaveProperty('enableReports');
    expect(body).not.toHaveProperty('enableSupportUsage');
    expect(body).not.toHaveProperty('enableService');
    expect(body).not.toHaveProperty('enableDocuments');
    expect(body).not.toHaveProperty('enableLifecycle');
    expect(body).not.toHaveProperty('enableHardwareHealth');
    expect(body).not.toHaveProperty('enableHardwareInventory');
    expect(body).not.toHaveProperty('enablePerformanceMetrics');
    expect(body).not.toHaveProperty('enableSoftwareInventory');
    expect(body).not.toHaveProperty('enableNetworkVisibility');
    expect(body).not.toHaveProperty('enableHourBlock');
    expect(body).not.toHaveProperty('enablePatchDetail');
    expect(body).not.toHaveProperty('enableVulnerabilityDetail');
    expect(body).not.toHaveProperty('enablePhysicalPlacement');
    expect(body).not.toHaveProperty('enableEdrVisibility');
    expect(body).not.toHaveProperty('canEditTrustPage');
  });

  it('applies private cache headers scoped to the authenticated viewer', async () => {
    dbState.rows = [{
      enableDashboard: false,
      enableSecurity: false,
      enableBackups: false,
      enableReports: false,
      enableSupportUsage: false,
    }];

    const response = await authenticatedApp.request('/branding');

    expect(response.headers.get('Cache-Control')).toContain('private');
    expect(response.headers.get('Vary')).toContain('Authorization');
    expect(response.headers.get('Vary')).toContain('Cookie');
  });
});

describe('GET /branding partner Custom CSS (#9674)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
  });

  it("serves the partner's CSS ahead of the org's, so the org's rules win the cascade", async () => {
    partnerCssMock.mockResolvedValue('.portal-card { color: red; }');
    dbState.rows = [{ customCss: '.portal-card { color: blue; }' }];

    const response = await authenticatedApp.request('/branding');

    expect(response.status).toBe(200);
    expect((await response.json()).branding.customCss).toBe(
      '.portal-card { color: red; }\n\n.portal-card { color: blue; }',
    );
    expect(partnerCssMock).toHaveBeenCalledWith(ORG_ID);
  });

  it("serves the org's CSS unchanged when the partner has none", async () => {
    dbState.rows = [{ customCss: '.portal-card { color: blue; }' }];

    const response = await authenticatedApp.request('/branding');

    expect((await response.json()).branding.customCss).toBe('.portal-card { color: blue; }');
  });

  it("serves the partner's CSS to an org that has never saved portal settings", async () => {
    partnerCssMock.mockResolvedValue('.portal-card { color: red; }');
    dbState.rows = [];

    const response = await authenticatedApp.request('/branding');

    expect(response.status).toBe(200);
    const body = await response.json();
    // Only the CSS: no row means no visibility flags, so every gated surface
    // still fails closed exactly as on the 404 default path.
    expect(body).toEqual({ branding: { customCss: '.portal-card { color: red; }' } });
    expect(response.headers.get('Cache-Control')).toContain('private');
  });

  it('is part of the ETag, so a partner CSS change is not answered 304', async () => {
    dbState.rows = [{ customCss: null }];
    partnerCssMock.mockResolvedValue('.a { color: red; }');
    const etagBefore = (await authenticatedApp.request('/branding')).headers.get('etag');
    partnerCssMock.mockResolvedValue('.a { color: green; }');

    const res = await authenticatedApp.request('/branding', { headers: { 'if-none-match': etagBefore ?? '' } });

    expect(res.status).toBe(200);
    expect((await res.json()).branding.customCss).toBe('.a { color: green; }');
  });
});

describe('GET /branding support contact fallback', () => {
  const partnerSettings = { contact: { phone: '555-0100', email: 'office@example.test', supportPhone: '555-0199', supportEmail: 'help@example.test' } };

  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
  });

  it.each([
    [{}, null, null],
    [{ supportEmail: 'help@example.test', supportPhone: ' ' }, 'help@example.test', null],
    [{ supportPhone: '555-0199' }, null, '555-0199'],
  ] as const)('public branding publishes only explicit support fields %j', async (explicit, email, phone) => {
    partnerSettingsMock.mockReturnValue({ contact: {
      phone: '555-0100', email: 'office@example.test', ...explicit,
    } });
    dbState.rows = [{ orgId: ORG_ID, customDomain: 'portal.example.test', domainVerified: true, supportPhone: null, supportEmail: null }];
    const app = new Hono();
    app.route('/', brandingRoutes);
    const response = await app.request('/branding/portal.example.test');
    expect(response.status).toBe(200);
    expect((await response.json()).branding).toMatchObject({ supportEmail: email, supportPhone: phone });
  });

  it('returns partner support contact alone when the org has no branding row', async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    const response = await authenticatedApp.request('/branding');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ branding: { supportEmail: 'help@example.test', supportPhone: '555-0199' } });
  });

  it('portal branding falls back to the partner support contact when the org has none', async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    dbState.rows = [{ orgId: ORG_ID, logoUrl: null, primaryColor: null, secondaryColor: null, supportEmail: null, supportPhone: '  ' }];

    const { branding } = await (await authenticatedApp.request('/branding')).json();

    expect(branding.supportEmail).toBe('help@example.test');
    expect(branding.supportPhone).toBe('555-0199');
  });

  it("the org's own support contact wins field by field", async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    dbState.rows = [{ orgId: ORG_ID, logoUrl: null, primaryColor: null, secondaryColor: null, supportEmail: 'org@example.test', supportPhone: null }];

    const { branding } = await (await authenticatedApp.request('/branding')).json();

    expect(branding.supportEmail).toBe('org@example.test');
    expect(branding.supportPhone).toBe('555-0199');
  });

  it('stays empty when neither the org nor the partner has a contact', async () => {
    dbState.rows = [{ orgId: ORG_ID, logoUrl: null, primaryColor: null, secondaryColor: null, supportEmail: null, supportPhone: null }];

    const { branding } = await (await authenticatedApp.request('/branding')).json();

    expect(branding.supportEmail).toBeNull();
    expect(branding.supportPhone).toBeNull();
  });
});

// #9673 (settings rules 3 + 5): the portal chrome follows the same partner
// default -> org override chain as the org's quotes and invoices.
describe('GET /branding partner brand fallback (#9673)', () => {
  const PARTNER_LOGO = 'data:image/png;base64,UEFSVE5FUg==';
  const ORG_LOGO = 'data:image/png;base64,T1JH';
  const partnerSettings = { branding: { logoUrl: PARTNER_LOGO, primaryColor: '#7c3aed', secondaryColor: '#0b1b2d' } };

  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
  });

  it("uses the partner's logo and colours when the org row leaves them empty", async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    dbState.rows = [{ orgId: ORG_ID, logoUrl: null, primaryColor: null, secondaryColor: null, enableTickets: true }];

    const { branding } = await (await authenticatedApp.request('/branding')).json();

    expect(branding.logoUrl).toBe(PARTNER_LOGO);
    expect(branding.primaryColor).toBe('#7c3aed');
    expect(branding.secondaryColor).toBe('#0b1b2d');
    expect(branding.enableTickets).toBe(true);
  });

  it("the org's own values win field by field", async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    dbState.rows = [{ orgId: ORG_ID, logoUrl: ORG_LOGO, primaryColor: null, secondaryColor: '#123456' }];

    const { branding } = await (await authenticatedApp.request('/branding')).json();

    expect(branding.logoUrl).toBe(ORG_LOGO);
    expect(branding.primaryColor).toBe('#7c3aed');
    expect(branding.secondaryColor).toBe('#123456');
  });

  it("serves the partner's brand to an org that has never saved portal settings, with no visibility flags", async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    dbState.rows = [];

    const response = await authenticatedApp.request('/branding');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      branding: { logoUrl: PARTNER_LOGO, primaryColor: '#7c3aed', secondaryColor: '#0b1b2d' },
    });
  });

  it('still 404s for an org with no row when the partner has no brand or CSS', async () => {
    partnerSettingsMock.mockReturnValue({ branding: { theme: 'dark' } });
    dbState.rows = [];

    const response = await authenticatedApp.request('/branding');

    expect(response.status).toBe(404);
  });

  it('selects the org columns the resolver needs, on both projections', async () => {
    dbState.rows = [{ orgId: ORG_ID, customDomain: 'portal.example.test', domainVerified: true }];
    await authenticatedApp.request('/branding');
    expect(dbState.selected).toEqual(expect.objectContaining({
      logoUrl: expect.anything(), primaryColor: expect.anything(), secondaryColor: expect.anything(),
    }));

    const publicApp = new Hono();
    publicApp.route('/', brandingRoutes);
    await publicApp.request('/branding/portal.example.test');
    expect(dbState.selected).toEqual(expect.objectContaining({
      logoUrl: expect.anything(), primaryColor: expect.anything(), secondaryColor: expect.anything(),
    }));
  });

  it('ignores a partner logo the renderers refuse', async () => {
    partnerSettingsMock.mockReturnValue({ branding: { logoUrl: 'http://insecure.example.com/l.png' } });
    dbState.rows = [{ orgId: ORG_ID, logoUrl: null, primaryColor: null, secondaryColor: null }];

    const { branding } = await (await authenticatedApp.request('/branding')).json();

    expect(branding.logoUrl).toBeNull();
  });

  it('is part of the ETag, so a partner logo change is not answered 304', async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    dbState.rows = [{ orgId: ORG_ID, logoUrl: null, primaryColor: null, secondaryColor: null }];
    const first = await authenticatedApp.request('/branding');
    const etag = first.headers.get('ETag')!;

    partnerSettingsMock.mockReturnValue({ branding: { logoUrl: ORG_LOGO } });
    const second = await authenticatedApp.request('/branding', { headers: { 'If-None-Match': etag } });

    expect(second.status).toBe(200);
  });

  // A transient partner-lookup failure must not be pinned for an hour at a
  // shared cache: the degraded answer is served but never cached.
  it('never caches a public answer built without the partner defaults', async () => {
    partnerDegradedMock.mockReturnValue(true);
    dbState.rows = [{ orgId: ORG_ID, customDomain: 'portal.example.test', domainVerified: true, logoUrl: ORG_LOGO, primaryColor: null, secondaryColor: null }];

    const publicApp = new Hono();
    publicApp.route('/', brandingRoutes);
    const response = await publicApp.request('/branding/portal.example.test');

    expect(response.status).toBe(200);
    expect((await response.json()).branding.logoUrl).toBe(ORG_LOGO);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('ETag')).toBeNull();
  });

  it('applies the same fallback on the public domain lookup', async () => {
    partnerSettingsMock.mockReturnValue(partnerSettings);
    dbState.rows = [{ orgId: ORG_ID, customDomain: 'portal.example.test', domainVerified: true, logoUrl: null, primaryColor: '#123456', secondaryColor: null }];

    const publicApp = new Hono();
    publicApp.route('/', brandingRoutes);
    const { branding } = await (await publicApp.request('/branding/portal.example.test')).json();

    expect(branding.logoUrl).toBe(PARTNER_LOGO);
    expect(branding.primaryColor).toBe('#123456');
    expect(branding.secondaryColor).toBe('#0b1b2d');
  });
});

describe('GET /branding canEditTrustPage (Trust Center W3d)', () => {
  afterEach(() => { capabilitiesMock.mockImplementation(async () => ({ canEditTrustPage: false })); });
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [{ enableSecurity: true }];
  });

  it('is false when the editor gate refuses (flag off, or not an org-admin contact)', async () => {
    capabilitiesMock.mockResolvedValue({ canEditTrustPage: false });
    const response = await authenticatedApp.request('/branding');
    expect(response.status).toBe(200);
    expect((await response.json()).branding.canEditTrustPage).toBe(false);
    expect(capabilitiesMock).toHaveBeenCalledWith({ id: 'pu1', orgId: ORG_ID });
  });

  it('is true when the flag is on and the session user is an org-admin contact', async () => {
    capabilitiesMock.mockResolvedValue({ canEditTrustPage: true });
    const response = await authenticatedApp.request('/branding');
    expect((await response.json()).branding.canEditTrustPage).toBe(true);
  });

  it('is part of the ETag, so a capability change is not answered 304', async () => {
    capabilitiesMock.mockResolvedValue({ canEditTrustPage: false });
    const etagOff = (await authenticatedApp.request('/branding')).headers.get('etag');
    capabilitiesMock.mockResolvedValue({ canEditTrustPage: true });
    const res = await authenticatedApp.request('/branding', { headers: { 'if-none-match': etagOff ?? '' } });
    expect(res.status).toBe(200);
    expect((await res.json()).branding.canEditTrustPage).toBe(true);
  });
});

describe('GET /branding/:domain (public)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
    dbState.where = undefined;
    dbState.selected = undefined;
  });

  it('does not require authentication and does not expose visibility flags', async () => {
    dbState.rows = [{
      id: 'b1',
      orgId: ORG_ID,
      logoUrl: null,
      faviconUrl: null,
      primaryColor: null,
      secondaryColor: null,
      accentColor: null,
      customDomain: 'portal.example.test',
      domainVerified: true,
      welcomeMessage: null,
      supportEmail: null,
      supportPhone: null,
      footerText: null,
      customCss: null,
      enableTickets: true,
      enableAssetCheckout: true,
      enableSelfService: true,
      enablePasswordReset: true,
    }];

    const publicApp = new Hono();
    publicApp.route('/', brandingRoutes);
    const response = await publicApp.request('/branding/portal.example.test');

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.branding.customDomain).toBe('portal.example.test');
    expect(body.branding).not.toHaveProperty('enableDashboard');
    expect(body.branding).not.toHaveProperty('enableSecurity');
    expect(body.branding).not.toHaveProperty('enableBackups');
    expect(body.branding).not.toHaveProperty('enableReports');
    expect(body.branding).not.toHaveProperty('enableSupportUsage');
    expect(body.branding).not.toHaveProperty('enableService');
    expect(body.branding).not.toHaveProperty('enableDocuments');
    expect(body.branding).not.toHaveProperty('enableLifecycle');
    expect(body.branding).not.toHaveProperty('enableHardwareHealth');
    expect(body.branding).not.toHaveProperty('enableHardwareInventory');
    expect(body.branding).not.toHaveProperty('enablePerformanceMetrics');
    expect(body.branding).not.toHaveProperty('enableSoftwareInventory');
    expect(body.branding).not.toHaveProperty('enableNetworkVisibility');
    expect(body.branding).not.toHaveProperty('enableHourBlock');
    expect(body.branding).not.toHaveProperty('enablePatchDetail');
    expect(body.branding).not.toHaveProperty('enableVulnerabilityDetail');
    expect(body.branding).not.toHaveProperty('enablePhysicalPlacement');
    expect(body.branding).not.toHaveProperty('enableEdrVisibility');
    expect(body.branding).not.toHaveProperty('canEditTrustPage');
    expect(response.headers.get('Cache-Control')).toContain('public');

    // Same reasoning as the authenticated case: the mock ignores the
    // projection, so the not.toHaveProperty assertions above only prove the
    // fixture is clean. This is the assertion that actually fails if a
    // visibility flag is ever added to the pre-auth, unauthenticated lookup.
    for (const flag of [
      'enableDevices',
      'enableDashboard',
      'enableSecurity',
      'enableBackups',
      'enableReports',
      'enableSupportUsage',
      'enableService',
      'enableDocuments',
      'enableLifecycle',
      'enableHardwareHealth',
      'enableHardwareInventory',
      'enablePerformanceMetrics',
      'enableSoftwareInventory',
      'enableNetworkVisibility',
      'enableHourBlock',
      'enablePatchDetail',
      'enableVulnerabilityDetail',
      'enablePhysicalPlacement',
      'enableEdrVisibility',
    ]) {
      expect(Object.keys(dbState.selected ?? {})).not.toContain(flag);
    }
  });

  it('returns chromeAccent for the public domain lookup', async () => {
    dbState.rows = [{
      customDomain: 'portal.example.test',
      domainVerified: true,
      chromeAccent: 'teal',
    }];

    const publicApp = new Hono();
    publicApp.route('/', brandingRoutes);
    const response = await publicApp.request('/branding/portal.example.test');

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.branding.chromeAccent).toBe('teal');
    expect(Object.keys(dbState.selected ?? {})).toContain('chromeAccent');
  });

  it("layers the partner's CSS ahead of the org's on the public domain lookup (#9674)", async () => {
    partnerCssMock.mockResolvedValue('.portal-card { color: red; }');
    dbState.rows = [{
      orgId: ORG_ID,
      customDomain: 'portal.example.test',
      domainVerified: true,
      customCss: '.portal-card { color: blue; }',
    }];

    const publicApp = new Hono();
    publicApp.route('/', brandingRoutes);
    const response = await publicApp.request('/branding/portal.example.test');

    expect(response.status).toBe(200);
    expect((await response.json()).branding.customCss).toBe(
      '.portal-card { color: red; }\n\n.portal-card { color: blue; }',
    );
    expect(partnerCssMock).toHaveBeenCalledWith(ORG_ID);
  });

  it('returns 404 when the domain is unverified or unknown', async () => {
    dbState.rows = [];

    const publicApp = new Hono();
    publicApp.route('/', brandingRoutes);
    const response = await publicApp.request('/branding/unknown.example.test');

    expect(response.status).toBe(404);
  });
});

// Portal registration W4 (#11381, plan D5): the org whose VERIFIED custom
// domain is the request host binds a Microsoft sign-in to that org.
describe('resolvePortalHostOrgId (D5 host binding)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
    dbState.where = undefined;
  });

  it('returns the org of a verified custom domain, looked up by the lowercased host', async () => {
    dbState.rows = [{ orgId: ORG_ID, customDomain: 'portal.acme.test', domainVerified: true }];
    expect(await resolvePortalHostOrgId('Portal.Acme.Test')).toBe(ORG_ID);
    const query = new PgDialect().sqlToQuery(dbState.where as SQL);
    expect(query.sql).toContain('"portal_branding"."custom_domain" = $1');
    expect(query.params).toEqual(['portal.acme.test']);
    // Only the org id is needed: the partner's portal defaults are never loaded.
    expect(partnerCssMock).not.toHaveBeenCalled();
  });

  it('returns null for an unverified domain', async () => {
    dbState.rows = [{ orgId: ORG_ID, customDomain: 'portal.acme.test', domainVerified: false }];
    expect(await resolvePortalHostOrgId('portal.acme.test')).toBeNull();
  });

  it('returns null for an unknown host (the shared portal host)', async () => {
    dbState.rows = [];
    expect(await resolvePortalHostOrgId('breeze.example.test')).toBeNull();
  });

  it('returns null for an empty host without querying', async () => {
    dbState.rows = [{ orgId: ORG_ID, customDomain: '', domainVerified: true }];
    expect(await resolvePortalHostOrgId('   ')).toBeNull();
    expect(dbState.where).toBeUndefined();
  });
});
