import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted with the vi.mock factories (they reference it), so it is declared as a
// var-like class expression via vi.hoisted.
/** Mutable actor so the reporting-totals cases can switch to an ORG-scoped token. */
const { authState, permChecks } = vi.hoisted(() => ({ authState: { value: {} as Record<string, unknown> }, permChecks: [] as string[] }));

// Mock the service layer — the settings routes are thin; we assert wiring,
// validation, and error mapping (mirrors invoices.test.ts).
vi.mock('../../services/invoiceService', () => ({
  updatePartnerBillingSettings: vi.fn(),
  updateOrgBillingSettings: vi.fn()
}));

// Sweep paper cut #4: PATCH /partner/billing-settings must write the same
// semantic audit shape /settings/partner's PATCH does (`partner.settings.update`
// via writeRouteAudit) — the generic route-derived fallback in index.ts silently
// skips a multi-org partner (resolveFallbackOrgId requires exactly one
// accessibleOrgIds entry or an org-scoped token), so without an explicit
// semantic audit here most partner admins get NO audit_logs row at all.
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/auditOrgResolver', () => ({ resolveAuditOrgIdForPartner: vi.fn(async () => 'audit-org-1') }));

// Multi-currency wave 7 (#3779): the reporting-totals route is thin — the money
// math lives in the service and is proven in reportingTotals.test.ts.
vi.mock('../../services/reportingTotals', async () => {
  // Only the two async, DB-touching functions are stubbed. `parseGroupsParam` is
  // the REAL parser, so these cases prove the route surfaces its 400s rather
  // than testing a stand-in that could drift from it.
  const actual = await vi.importActual<typeof import('../../services/reportingTotals')>(
    '../../services/reportingTotals');
  return {
    parseGroupsParam: actual.parseGroupsParam,
    computeReportingTotal: vi.fn(),
    resolvePartnerReportingCurrency: vi.fn(),
  };
});

// InvoiceServiceError lives in invoiceTypes; the shared route helpers import it.
vi.mock('../../services/invoiceTypes', () => ({
  InvoiceServiceError: class InvoiceServiceError extends Error {
    constructor(msg: string, public status = 400, public code?: string) { super(msg); }
  }
}));

// Mock auth middleware to inject a partner-scoped actor with invoice perms.
vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', authState.value);
    await next();
  },
  requireScope: () => async (_c: any, next: any) => next(),
  requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
    permChecks.push(`${resource}:${action}`);
    if (resource === 'billing_profiles' && authState.value.profileWriteDenied) return c.json({ error: 'Permission denied' }, 403);
    if (resource === 'agreements' && authState.value.agreementsSendDenied) return c.json({ error: 'Permission denied' }, 403);
    if (resource === 'billing' && action === 'manage' && authState.value.billingManageDenied) return c.json({ error: 'Permission denied' }, 403);
    await next();
  },
  requireMfa: () => async (c: any, next: any) => {
    if ((c.get('auth') as any)?.token?.mfa !== true) {
      return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    }
    await next();
  },
}));

import { invoiceSettingsRoutes } from './settings';
import * as reporting from '../../services/reportingTotals';
import { ExchangeRateServiceError } from '../../services/exchangeRateService';
import * as svc from '../../services/invoiceService';
import { BillingProfileServiceError } from '../../services/billingProfileService';
import { InvoiceServiceError } from '../../services/invoiceTypes';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../../services/partnerWideAccess';
import * as auditEvents from '../../services/auditEvents';
import * as orgsModule from '../../services/auditOrgResolver';

const ORG_ID = '22222222-2222-2222-2222-222222222222';

function jsonBody(body: unknown) {
  return { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

const PARTNER_ACTOR = {
  user: { id: 'u1' }, partnerId: 'p1', orgId: null, scope: 'partner', accessibleOrgIds: null,
  partnerOrgAccess: 'all', token: { mfa: true },
};
const ORG_ACTOR = {
  user: { id: 'u2' }, partnerId: 'p1', orgId: ORG_ID, scope: 'organization', accessibleOrgIds: [ORG_ID],
  token: { mfa: true },
};

describe('billing settings routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.value = { ...PARTNER_ACTOR };
  });

  it('PATCH /partner/billing-settings updates partner config', async () => {
    (svc.updatePartnerBillingSettings as any).mockResolvedValue({
      currencyCode: 'EUR', defaultTaxRate: '0.200', invoiceNumberPrefix: 'EU', invoiceTermsDays: 14, invoiceFooter: 'Thanks'
    });
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'EUR', defaultTaxRate: 0.2, invoiceNumberPrefix: 'EU', invoiceTermsDays: 14, invoiceFooter: 'Thanks'
    }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.data.currencyCode).toBe('EUR');
    expect(svc.updatePartnerBillingSettings).toHaveBeenCalledWith(
      expect.objectContaining({ currencyCode: 'EUR', invoiceNumberPrefix: 'EU', invoiceTermsDays: 14 }),
      expect.objectContaining({ partnerId: 'p1' })
    );
  });

  describe('#9075 W4a: agreement defaults ride the same PATCH, gated additionally on agreements:send', () => {
    const base = { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 };
    const agreementFields = { agreementDefaultExpiryDays: 14, agreementReminderIntervalDays: 3, agreementMaxReminders: 2 };

    it('writes the agreement fields for a caller holding agreements:send — and checks exactly that grant', async () => {
      permChecks.length = 0;
      (svc.updatePartnerBillingSettings as any).mockResolvedValue({ ...base, ...agreementFields });
      const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({ ...base, ...agreementFields }));
      expect(res.status).toBe(200);
      expect(permChecks).toEqual(['invoices:write', 'agreements:send']);
      expect(svc.updatePartnerBillingSettings).toHaveBeenCalledWith(
        expect.objectContaining(agreementFields), expect.objectContaining({ partnerId: 'p1' }));
    });

    it('a null interval (reminders off) is a valid write', async () => {
      (svc.updatePartnerBillingSettings as any).mockResolvedValue(base);
      const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({ ...base, agreementReminderIntervalDays: null }));
      expect(res.status).toBe(200);
      expect(svc.updatePartnerBillingSettings).toHaveBeenCalledWith(
        expect.objectContaining({ agreementReminderIntervalDays: null }), expect.anything());
    });

    for (const [key, value] of Object.entries(agreementFields)) {
      it(`any agreement field (${key}) without agreements:send → 403, nothing written`, async () => {
        authState.value = { ...PARTNER_ACTOR, agreementsSendDenied: true };
        const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({ ...base, [key]: value }));
        expect(res.status).toBe(403);
        expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
      });
    }

    it('switching reminders OFF (a null interval) is also gated — null is present, not absent', async () => {
      authState.value = { ...PARTNER_ACTOR, agreementsSendDenied: true };
      const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({ ...base, agreementReminderIntervalDays: null }));
      expect(res.status).toBe(403);
      expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
    });

    it('a save with NO agreement fields needs no agreements:send (the rest of the page keeps working)', async () => {
      permChecks.length = 0;
      authState.value = { ...PARTNER_ACTOR, agreementsSendDenied: true };
      (svc.updatePartnerBillingSettings as any).mockResolvedValue(base);
      const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody(base));
      expect(res.status).toBe(200);
      expect(permChecks).toEqual(['invoices:write']);
    });

    it('out-of-range values → 400', async () => {
      for (const bad of [{ agreementDefaultExpiryDays: 0 }, { agreementReminderIntervalDays: 31 }, { agreementMaxReminders: 11 }]) {
        const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({ ...base, ...bad }));
        expect(res.status).toBe(400);
      }
      expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
    });
  });

  // Sweep paper cut #4: a successful save must write an audit_logs row, the
  // same way /settings/partner's PATCH does (writeRouteAudit +
  // resolveAuditOrgIdForPartner, action 'partner.settings.update').
  it('PATCH /partner/billing-settings writes a semantic audit row on success', async () => {
    (svc.updatePartnerBillingSettings as any).mockResolvedValue({
      currencyCode: 'EUR', defaultTaxRate: '0.200', invoiceNumberPrefix: 'EU', invoiceTermsDays: 14, invoiceFooter: 'Thanks'
    });
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'EUR', defaultTaxRate: 0.2, invoiceNumberPrefix: 'EU', invoiceTermsDays: 14, invoiceFooter: 'Thanks'
    }));
    expect(res.status).toBe(200);
    expect(orgsModule.resolveAuditOrgIdForPartner).toHaveBeenCalledWith('p1');
    expect(auditEvents.writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: 'audit-org-1',
        action: 'partner.billing_settings.update',
        resourceType: 'partner',
      }),
    );
  });

  it('PATCH /partner/billing-settings does NOT write an audit row when the service call fails validation (→ 400)', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'not-valid',
    }));
    expect(res.status).toBe(400);
    expect(auditEvents.writeRouteAudit).not.toHaveBeenCalled();
  });

  it.each(['selected', 'none'] as const)(
    'PATCH /partner/billing-settings denies partnerOrgAccess=%s before validation or service effects',
    async (partnerOrgAccess) => {
      authState.value = { ...PARTNER_ACTOR, partnerOrgAccess };

      const res = await invoiceSettingsRoutes.request(
        '/partner/billing-settings',
        jsonBody({ currencyCode: 'not-valid' }),
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: 'ACCESS_DENIED' });
      expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
    },
  );

  it('PATCH /partner/billing-settings requires MFA before validation or service effects', async () => {
    authState.value = { ...PARTNER_ACTOR, token: { mfa: false } };

    const res = await invoiceSettingsRoutes.request(
      '/partner/billing-settings',
      jsonBody({ currencyCode: 'not-valid' }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
    expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
  });

  it('PATCH /partner/billing-settings preserves system-scope administration', async () => {
    authState.value = {
      ...PARTNER_ACTOR,
      scope: 'system',
      partnerOrgAccess: null,
    };
    (svc.updatePartnerBillingSettings as any).mockResolvedValue({ currencyCode: 'USD' });

    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
    }));

    expect(res.status).toBe(200);
    expect(svc.updatePartnerBillingSettings).toHaveBeenCalledOnce();
  });

  it('#3205 W07: PATCH /partner/billing-settings round-trips invoiceDeviceAppendix', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceDeviceAppendix: true,
    }));
    expect(res.status).toBe(200);
    expect((svc.updatePartnerBillingSettings as any).mock.calls[0]![0]).toMatchObject({ invoiceDeviceAppendix: true });
  });

  it('#8604: PATCH /partner/billing-settings round-trips the line itemization defaults', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      invoiceLineGrouping: 'day', invoiceLineShowDate: true, invoiceLineShowNote: false, invoiceLineShowWorkedTime: false,
    }));
    expect(res.status).toBe(200);
    expect((svc.updatePartnerBillingSettings as any).mock.calls[0]![0]).toMatchObject({
      invoiceLineGrouping: 'day', invoiceLineShowDate: true, invoiceLineShowNote: false, invoiceLineShowWorkedTime: false,
    });
  });

  it('#8604: an unknown line grouping is a 400, never silently dropped', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceLineGrouping: 'week',
    }));
    expect(res.status).toBe(400);
    expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
  });

  it('#6635: PATCH /partner/billing-settings round-trips notifyCustomerOnBehalfAcceptance', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, notifyCustomerOnBehalfAcceptance: true,
    }));
    expect(res.status).toBe(200);
    expect((svc.updatePartnerBillingSettings as any).mock.calls[0]![0]).toMatchObject({ notifyCustomerOnBehalfAcceptance: true });
  });

  it('PATCH /partner/billing-settings rejects a bad currency code (→ 400, no service call)', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'EURO', invoiceNumberPrefix: 'EU', invoiceTermsDays: 14
    }));
    expect(res.status).toBe(400);
    expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
  });

  it('PATCH /partner/billing-settings rejects out-of-range terms days (→ 400)', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 999
    }));
    expect(res.status).toBe(400);
    expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
  });

  // #3430 — billingWebsite is snapshotted onto issued invoices/quotes and
  // rendered in branded PDFs and the customer portal, so a dangerous scheme
  // must be rejected at the boundary rather than persisted on a 200.
  it.each(['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd'])(
    'PATCH /partner/billing-settings rejects billingWebsite %j (→ 400, no service call)',
    async (billingWebsite) => {
      const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
        currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, billingWebsite
      }));
      expect(res.status).toBe(400);
      expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
    }
  );

  it('PATCH /partner/billing-settings accepts an https billingWebsite', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      billingWebsite: 'https://acme.example.com'
    }));
    expect(res.status).toBe(200);
    expect(svc.updatePartnerBillingSettings).toHaveBeenCalledWith(
      expect.objectContaining({ billingWebsite: 'https://acme.example.com' }),
      expect.objectContaining({ partnerId: 'p1' })
    );
  });

  it('PATCH /partner/billing-settings persists documentTheme and documentPageSize', async () => {
    (svc.updatePartnerBillingSettings as any).mockResolvedValue({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      documentTheme: 'condensed', documentPageSize: 'letter',
    });
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      documentTheme: 'condensed', documentPageSize: 'letter'
    }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.data.documentTheme).toBe('condensed');
    expect(data.data.documentPageSize).toBe('letter');
    expect(svc.updatePartnerBillingSettings).toHaveBeenCalledWith(
      expect.objectContaining({ documentTheme: 'condensed', documentPageSize: 'letter' }),
      expect.objectContaining({ partnerId: 'p1' })
    );
  });

  it('PATCH /partner/billing-settings rejects an invalid documentTheme (→ 400, no service call)', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, documentTheme: 'garish'
    }));
    expect(res.status).toBe(400);
    expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
  });

  // #12097: null = no choice; documents follow the partner's region default.
  it('PATCH /partner/billing-settings accepts documentPageSize null (back to the region default)', async () => {
    (svc.updatePartnerBillingSettings as any).mockResolvedValue({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      documentPageSize: 'a4', documentPageSizeChoice: null, documentPageSizeFallback: 'letter',
    });
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, documentPageSize: null,
    }));
    expect(res.status).toBe(200);
    expect(svc.updatePartnerBillingSettings).toHaveBeenCalledWith(
      expect.objectContaining({ documentPageSize: null }),
      expect.objectContaining({ partnerId: 'p1' })
    );
  });

  it('PATCH /partner/billing-settings rejects an invalid documentPageSize (→ 400, no service call)', async () => {
    const res = await invoiceSettingsRoutes.request('/partner/billing-settings', jsonBody({
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, documentPageSize: 'legal'
    }));
    expect(res.status).toBe(400);
    expect(svc.updatePartnerBillingSettings).not.toHaveBeenCalled();
  });

  it('PATCH /orgs/:orgId/billing-settings updates org config', async () => {
    (svc.updateOrgBillingSettings as any).mockResolvedValue({ id: ORG_ID, taxExempt: true, taxRate: null });
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({
      taxId: 'GB123', taxExempt: true, billingAddressLine1: '1 High St', billingAddressCountry: 'GB'
    }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.data.taxExempt).toBe(true);
    expect(svc.updateOrgBillingSettings).toHaveBeenCalledWith(
      ORG_ID,
      expect.objectContaining({ taxId: 'GB123', taxExempt: true, billingAddressCountry: 'GB' }),
      expect.objectContaining({ partnerId: 'p1' })
    );
  });

  it('PATCH /orgs/:orgId/billing-settings hands the caller as the recipient authority for the billing contact', async () => {
    (svc.updateOrgBillingSettings as any).mockResolvedValue({ id: ORG_ID });
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ billingContactEmail: 'ap@example.test' }));
    expect(res.status).toBe(200);
    const actor = vi.mocked(svc.updateOrgBillingSettings).mock.calls.at(-1)![2] as any;
    expect(actor.reportRecipientAuthority?.auth).toBe(authState.value);
  });

  it('PATCH /orgs/:orgId/billing-settings requires MFA before validation or service effects', async () => {
    authState.value = { ...PARTNER_ACTOR, token: { mfa: false } };
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ taxExempt: true }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
    expect(svc.updateOrgBillingSettings).not.toHaveBeenCalled();
  });

  it.each(['33333333-3333-4333-8333-333333333333', null])('accepts billingProfileId %s alongside settings', async billingProfileId => {
    vi.mocked(svc.updateOrgBillingSettings).mockResolvedValue({ id: ORG_ID } as any);
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ billingProfileId, taxExempt: true }));
    expect(res.status).toBe(200);
    expect(svc.updateOrgBillingSettings).toHaveBeenCalledWith(ORG_ID, { billingProfileId, taxExempt: true }, expect.anything());
  });

  it('requires profile write permission when changing the assignment', async () => {
    authState.value.profileWriteDenied = true;
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ billingProfileId: null, taxExempt: true }));
    expect(res.status).toBe(403);
    expect(svc.updateOrgBillingSettings).not.toHaveBeenCalled();
  });

  it('keeps settings-only patches available without profile write permission', async () => {
    authState.value.profileWriteDenied = true;
    vi.mocked(svc.updateOrgBillingSettings).mockResolvedValue({ id: ORG_ID } as any);
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ taxExempt: true }));
    expect(res.status).toBe(200);
  });

  it.each([
    [{ billingContactEmail: 'ap@customer.example' }],
    [{ billingContactEmail: null }],
    [{ billingContactName: 'Accounts Payable' }],
    [{ billingContactName: null }],
    [{ taxExempt: true, billingContactEmail: 'ap@customer.example' }],
  ])('requires billing manage permission when changing the billing contact (%o)', async body => {
    authState.value.billingManageDenied = true;
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody(body));
    expect(res.status).toBe(403);
    expect(svc.updateOrgBillingSettings).not.toHaveBeenCalled();
  });

  it('keeps non-contact patches available without billing manage permission', async () => {
    authState.value.billingManageDenied = true;
    vi.mocked(svc.updateOrgBillingSettings).mockResolvedValue({ id: ORG_ID } as any);
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({
      taxExempt: true, invoiceTermsDays: 30, billingAddressLine1: '1 High St',
    }));
    expect(res.status).toBe(200);
  });

  it('requires both permissions when a patch changes the assignment and the billing contact', async () => {
    vi.mocked(svc.updateOrgBillingSettings).mockResolvedValue({ id: ORG_ID } as any);
    const body = { billingProfileId: null, billingContactEmail: 'ap@customer.example' };

    authState.value = { ...PARTNER_ACTOR, billingManageDenied: true };
    expect((await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody(body))).status).toBe(403);
    authState.value = { ...PARTNER_ACTOR, profileWriteDenied: true };
    expect((await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody(body))).status).toBe(403);
    expect(svc.updateOrgBillingSettings).not.toHaveBeenCalled();

    authState.value = { ...PARTNER_ACTOR };
    expect((await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody(body))).status).toBe(200);
  });

  it.each([
    [404, 'PROFILE_NOT_FOUND'], [404, 'ORG_NOT_FOUND'], [409, 'PROFILE_CURRENCY_MISMATCH'],
  ])('maps assignment errors to %s %s', async (status, code) => {
    vi.mocked(svc.updateOrgBillingSettings).mockRejectedValueOnce(new BillingProfileServiceError('Invalid assignment', status as number, code as string));
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ billingProfileId: '33333333-3333-4333-8333-333333333333' }));
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
  });

  it.each(['bad-id', 123, {}])('rejects invalid billingProfileId %j', async billingProfileId => {
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ billingProfileId }));
    expect(res.status).toBe(400);
    expect(svc.updateOrgBillingSettings).not.toHaveBeenCalled();
  });

  // Settings consolidation W06 (#6229): org payment-terms override.
  it.each([0, 14, null])('passes invoiceTermsDays %s through to the service', async (invoiceTermsDays) => {
    vi.mocked(svc.updateOrgBillingSettings).mockResolvedValue({ id: ORG_ID, invoiceTermsDays } as any);
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ invoiceTermsDays }));
    expect(res.status).toBe(200);
    expect(svc.updateOrgBillingSettings).toHaveBeenCalledWith(ORG_ID, { invoiceTermsDays }, expect.anything());
  });

  it.each([-1, 366, 2.5])('rejects out-of-range invoiceTermsDays %s (→ 400, no service call)', async (invoiceTermsDays) => {
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ invoiceTermsDays }));
    expect(res.status).toBe(400);
    expect(svc.updateOrgBillingSettings).not.toHaveBeenCalled();
  });

  it('PATCH /orgs/:orgId/billing-settings rejects a non-UUID orgId (→ 400, no service call)', async () => {
    const res = await invoiceSettingsRoutes.request('/orgs/not-a-uuid/billing-settings', jsonBody({ taxExempt: true }));
    expect(res.status).toBe(400);
    expect(svc.updateOrgBillingSettings).not.toHaveBeenCalled();
  });

  it('maps an InvoiceServiceError to its HTTP status + code', async () => {
    (svc.updateOrgBillingSettings as any).mockRejectedValue(
      new InvoiceServiceError('Organization access denied', 403, 'ORG_DENIED')
    );
    const res = await invoiceSettingsRoutes.request(`/orgs/${ORG_ID}/billing-settings`, jsonBody({ taxExempt: true }));
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.code).toBe('ORG_DENIED');
  });

  // -------------------------------------------------------------------------
  // Multi-currency wave 7 (#3779): GET /billing/reporting-totals.
  // Reporting-only FX, converted SERVER-side (spec §8) — the browser never
  // multiplies money. Deliberately permission-free and readable by an
  // ORGANIZATION-scoped token, whose target currency is derived from the actor's
  // partner rather than /orgs/partners/me (partner-scope only, orgs.ts:723).
  // -------------------------------------------------------------------------
  const TOTAL = {
    status: 'available', targetCurrencyCode: 'CAD', requestedDate: '2026-09-03', maxStalenessDays: 7,
    rateDate: '2026-09-02', total: '22715.00', groups: [], unavailableCurrencyCodes: [],
  };

  it('GET /billing/reporting-totals returns the service result under data', async () => {
    (reporting.computeReportingTotal as any).mockResolvedValue(TOTAL);
    const res = await invoiceSettingsRoutes.request(
      '/billing/reporting-totals?groups=USD:12300.00,EUR:4100.00&to=CAD&date=2026-09-03');
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual(TOTAL);
    expect(reporting.computeReportingTotal).toHaveBeenCalledWith(
      [{ currencyCode: 'USD', amount: '12300.00' }, { currencyCode: 'EUR', amount: '4100.00' }],
      'CAD',
      // Passed through VERBATIM — never defaulted to today server-side.
      '2026-09-03',
    );
    // The client cannot widen the staleness ceiling: there is no such param.
    expect(reporting.computeReportingTotal).toHaveBeenCalledTimes(1);
    expect((reporting.computeReportingTotal as any).mock.calls[0]).toHaveLength(3);
    expect(reporting.resolvePartnerReportingCurrency).not.toHaveBeenCalled();
  });

  it('derives the target from the actor PARTNER for an organization-scoped token (no /orgs/partners/me)', async () => {
    authState.value = { ...ORG_ACTOR };
    (reporting.resolvePartnerReportingCurrency as any).mockResolvedValue('GBP');
    (reporting.computeReportingTotal as any).mockResolvedValue({ ...TOTAL, targetCurrencyCode: 'GBP' });
    const res = await invoiceSettingsRoutes.request('/billing/reporting-totals?groups=USD:1.00&date=2026-09-03');
    expect(res.status).toBe(200);
    expect((await res.json()).data.targetCurrencyCode).toBe('GBP');
    expect(reporting.resolvePartnerReportingCurrency).toHaveBeenCalledWith('p1');
    expect((reporting.computeReportingTotal as any).mock.calls[0][1]).toBe('GBP');
  });

  it('returns 409 NO_REPORTING_CURRENCY when the partner has none — never a USD substitute', async () => {
    (reporting.resolvePartnerReportingCurrency as any).mockResolvedValue(null);
    const res = await invoiceSettingsRoutes.request('/billing/reporting-totals?groups=USD:1.00&date=2026-09-03');
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('NO_REPORTING_CURRENCY');
    expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
  });

  it.each(['USD', 'USD:', ':12', 'USD:abc', 'USD:-5'])(
    'rejects the malformed groups value %j (→ 400, no service call)', async (groups) => {
      const res = await invoiceSettingsRoutes.request(
        `/billing/reporting-totals?groups=${encodeURIComponent(groups)}&to=CAD&date=2026-09-03`);
      expect(res.status).toBe(400);
      expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
    });

  it('rejects a duplicated currency in groups (→ 400)', async () => {
    const res = await invoiceSettingsRoutes.request(
      '/billing/reporting-totals?groups=USD:1.00,USD:2.00&to=CAD&date=2026-09-03');
    expect(res.status).toBe(400);
    expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
  });

  it('rejects more than 34 groups (→ 400)', async () => {
    const groups = Array.from({ length: 35 }, (_, i) => `USD:${i}.00`).join(',');
    const res = await invoiceSettingsRoutes.request(
      `/billing/reporting-totals?groups=${encodeURIComponent(groups)}&to=CAD&date=2026-09-03`);
    expect(res.status).toBe(400);
    expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
  });

  it('rejects an unknown currency code in to (→ 400)', async () => {
    const res = await invoiceSettingsRoutes.request('/billing/reporting-totals?groups=USD:1.00&to=ZZZ&date=2026-09-03');
    expect(res.status).toBe(400);
    expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
  });

  it('rejects an unknown currency code in groups (→ 400)', async () => {
    const res = await invoiceSettingsRoutes.request('/billing/reporting-totals?groups=ZZZ:1.00&to=CAD&date=2026-09-03');
    expect(res.status).toBe(400);
    expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
  });

  it('rejects a missing date (→ 400) — never defaulted to today', async () => {
    const res = await invoiceSettingsRoutes.request('/billing/reporting-totals?groups=USD:1.00&to=CAD');
    expect(res.status).toBe(400);
    expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
  });

  it('rejects an unknown query param (strict schema → 400)', async () => {
    const res = await invoiceSettingsRoutes.request(
      '/billing/reporting-totals?groups=USD:1.00&to=CAD&date=2026-09-03&maxStalenessDays=90');
    expect(res.status).toBe(400);
    expect(reporting.computeReportingTotal).not.toHaveBeenCalled();
  });

  it('returns an UNAVAILABLE result as HTTP 200 data, not an error status', async () => {
    const unavailable = { ...TOTAL, status: 'unavailable', total: null, rateDate: null, unavailableCurrencyCodes: ['NGN'] };
    (reporting.computeReportingTotal as any).mockResolvedValue(unavailable);
    const res = await invoiceSettingsRoutes.request('/billing/reporting-totals?groups=NGN:1.00&to=CAD&date=2026-09-03');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('unavailable');
    expect(body.data.total).toBeNull();
  });

  it('maps an ExchangeRateServiceError to its status + code', async () => {
    (reporting.computeReportingTotal as any).mockRejectedValue(
      new ExchangeRateServiceError(400, 'INVALID_DATE', '2026-02-30 is not a real calendar date'));
    const res = await invoiceSettingsRoutes.request('/billing/reporting-totals?groups=USD:1.00&to=CAD&date=2026-02-30');
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('INVALID_DATE');
  });
});
