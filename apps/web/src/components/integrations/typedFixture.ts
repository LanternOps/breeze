import { vi } from "vitest";

/** What the server answers to the cards with a form, for the tests about text that is typed and not saved. */
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Answer = (init?: RequestInit) => Response | Promise<Response>;
const STAMP = "2026-06-18T12:00:00.000Z";

/** By method and path, without the query; what is not here answers with an empty list. */
export function typedServer(): Record<string, Answer> {
  const row = { isActive: true, lastSyncAt: STAMP, lastSyncStatus: "success", lastSyncError: null, createdAt: STAMP, updatedAt: STAMP, partnerId: "p-1" };
  const kept: Record<string, Record<string, unknown>> = {
    huntress: { ...row, id: "h-1", name: "Huntress prod", accountId: "acc-1", hasWebhookSecret: true, hasAccountKey: true },
    s1: { ...row, id: "s-1", name: "S1 prod", managementUrl: "https://s1.example.com" },
    pax8: { ...row, id: "x-1", name: "Pax8 prod", hasClientId: true, hasClientSecret: true, hasWebhookSecret: false },
    google: { connected: true, customerDomain: "example.com", adminEmail: "admin@example.com", status: "active", lastVerifiedAt: null },
    m365: { connected: true, tenantId: "11111111-1111-4111-8111-111111111111", clientId: "app-1", status: "active", lastVerifiedAt: null },
    backup: {
      id: "b-1", provider: "cove", name: "Cove prod", baseUrl: "https://backup.example.com", vendorRootName: null, isActive: true,
      status: "connected", syncIntervalMinutes: 30, showProviderNameInPortal: false, lastSyncAt: null, lastSyncStatus: null,
      lastSyncError: null, lastSyncCustomers: 0, lastSyncUnmappedCustomers: 0, lastSyncDevices: 0, lastSyncUnmappedDevices: 0,
      lastSyncLinkedDevices: 0, lastSyncAmbiguousDevices: 0, hasCredentials: true,
    },
    edr: {
      id: "e-1", partnerId: "p-1", provider: "bitdefender", name: "EDR prod", baseUrl: null, region: null, isActive: true, status: "connected",
      detectionIntervalMinutes: null, inventoryIntervalMinutes: 30, effectiveDetectionIntervalMinutes: 5, effectiveInventoryIntervalMinutes: 30,
      capabilitiesSnapshot: null, hasCredentials: true, hasWebhookSecret: false, actionsEnabled: false, pushSupported: false, pushEnabled: false,
    },
    accounting: {
      status: "connected", environment: "production", pushMode: "auto", connectedAt: STAMP, lastError: null, pullPayments: true, lastReconcileAt: null,
      autopayEnabled: true, feeIncomeItemRef: "fee-item", feeIncomeAccountRef: null, feeAccountingErrorCount: 0, defaultIncomeAccountRef: "income-1",
      capabilities: { invoicePush: true, paymentPull: true, paymentPush: false, mapping: true, customerImport: false },
    },
  };
  const save = (key: string): Answer => (init) => {
    kept[key] = { ...kept[key], ...JSON.parse(String(init?.body)) };
    return json({ data: kept[key], ...kept[key] });
  };
  return {
    "GET /huntress/integration": () => json({ data: kept.huntress }),
    "POST /huntress/integration": save("huntress"),
    "DELETE /huntress/integration": () => { kept.huntress = null as never; return json({ success: true }); },
    "GET /s1/integration": () => json({ data: kept.s1 }),
    "POST /s1/integration": save("s1"),
    "DELETE /s1/integration": () => { kept.s1 = null as never; return json({ success: true }); },
    "GET /s1/status": () => json({ mapped: true, summary: null }),
    "GET /s1/sites": () => json({ integrationId: "s-1", data: [] }),
    "GET /pax8/integration": () => json({ data: kept.pax8 }),
    "POST /pax8/integration": save("pax8"),
    "GET /pax8/subscriptions": () => json({ data: [], total: 0 }),
    "GET /google/connection": () => json(kept.google),
    "POST /google/connection": save("google"),
    "DELETE /google/connection": () => json({ success: true }),
    "GET /m365/connection": () => json(kept.m365),
    "POST /m365/connection": save("m365"),
    "DELETE /m365/connection": () => json({ success: true }),
    "GET /backup/providers/connections": () => json({ data: [kept.backup] }),
    "PATCH /backup/providers/connections/b-1": save("backup"),
    "POST /backup/providers/connections": () => json({ data: kept.backup }),
    "GET /edr/connections": () => json({ data: [kept.edr] }),
    "PATCH /edr/connections/e-1": save("edr"),
    "POST /edr/connections": () => json({ data: kept.edr }),
    "GET /edr/providers": () => json({ data: [{
      key: "bitdefender", label: "GravityZone",
      credentialFields: [{ name: "apiKey", label: "API key", secret: true, required: true }],
      baseUrlPolicy: { required: false, pathPrefix: null },
      capabilities: { defaultIntervals: { detectionsMinutes: 5, inventoryMinutes: 60 } },
    }] }),
    "GET /edr/connections/e-1/tenants": () => json({ data: [], suggestions: [], summary: { tenants: 0, unmappedTenants: 0, unmappedEndpointCount: 0 } }),
    "GET /accounting/providers": () => json({
      data: [{ id: "quickbooks", displayName: "QuickBooks", configured: true }, { id: "xero", displayName: "Xero", configured: true }],
      activeConnection: { provider: "quickbooks", status: "connected" },
    }),
    "GET /accounting/quickbooks": () => json(kept.accounting),
    "GET /accounting/quickbooks/income-accounts": () => json({ data: [{ id: "income-1", displayName: "Sales" }, { id: "income-2", displayName: "Services" }] }),
    "PATCH /accounting/quickbooks/settings": save("accounting"),
    "GET /partner/stripe-connect": () => json({ status: "disconnected" }),
    "POST /partner/stripe-connect/key": () => json({ success: true }),
  };
}

export const answerFrom = (fetchWithAuth: ReturnType<typeof vi.fn>, server: () => Record<string, Answer>) =>
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) =>
    (server()[`${init?.method ?? "GET"} ${url.split("?")[0]}`] ?? (() => json({ data: [], count: 0 })))(init));
