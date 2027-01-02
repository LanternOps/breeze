import "@/lib/i18n";
import type { ComponentType } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What each card with a form tells the page about text that is typed and not saved. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
vi.mock("@/lib/authScope", async (importOriginal) => {
  const claims = { scope: "partner", orgId: null, partnerId: "p-1" };
  return {
    ...(await importOriginal<typeof import("@/lib/authScope")>()),
    useJwtClaims: () => ({ status: "resolved", claims }),
    getJwtClaims: () => claims,
  };
});
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

import { PageWithGuard, asksBeforeLeaving } from "../settings/unsavedFormsFixture";
import { useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import AccountingConnectionPanel from "./AccountingConnectionPanel";
import AccountingSettingsStep from "./AccountingSettingsStep";
import BackupProvidersIntegration from "./BackupProvidersIntegration";
import EdrProvidersIntegration from "./EdrProvidersIntegration";
import GoogleWorkspaceIntegration from "./GoogleWorkspaceIntegration";
import HuntressIntegration from "./HuntressIntegration";
import LinkSubscriptionPicker from "./LinkSubscriptionPicker";
import M365Integration from "./M365Integration";
import Pax8Integration from "./Pax8Integration";
import SecurityIntegration from "./SecurityIntegration";
import StripePaymentsIntegration from "./StripePaymentsIntegration";
import { answerFrom, json, typedServer } from "./typedFixture";

let server: ReturnType<typeof typedServer>;

beforeEach(() => {
  useAuthStore.setState({ user: { id: "u-1", canManagePartnerWide: true, permissions: [{ resource: "*", action: "*" }] } as never });
  useOrgStore.setState({ currentOrgId: "org-a", allOrgs: false, organizations: [{ id: "org-a", name: "Acme" }, { id: "org-b", name: "Borealis" }] as never });
  server = typedServer();
  answerFrom(fetchWithAuth, () => server);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null });
  vi.restoreAllMocks();
});

const find = (name: string): HTMLInputElement | HTMLTextAreaElement =>
  (screen.queryByTestId(name) ?? screen.getByLabelText(name, { exact: false, selector: "input, textarea, select" })) as HTMLInputElement;
/** The fields of the Google card have no label of their own. */
const google = (index: number) => () => document.querySelectorAll<HTMLInputElement>("fieldset input, fieldset textarea")[index]!;
const type = (field: string | (() => HTMLInputElement), value: string) =>
  fireEvent.change(typeof field === "string" ? find(field) : field(), { target: { value } });
const press = (name: string | RegExp) =>
  fireEvent.click((typeof name === "string" ? screen.queryByTestId(name) : null) ?? screen.getByRole("button", { name }));
/** Lets every answer that is on its way arrive. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

type Field = string | (() => HTMLInputElement);
interface Case {
  card: string;
  Card: ComponentType;
  /** Presses what opens the form, when it is not open. */
  open?: string;
  /** A field whose value came from the server, and that value; "" for an empty one. */
  text: Field;
  loaded: string;
  other: string;
  secret?: Field;
  save: string | RegExp;
  request: string;
  /** Typed as well before the save. */
  also?: [Field, string][];
}
const CASES: Case[] = [
  { card: "Google Workspace", Card: GoogleWorkspaceIntegration, text: google(1), loaded: "admin@example.com", other: "root@example.com", secret: google(2), save: "Update connection", request: "POST /google/connection" },
  { card: "Microsoft 365", Card: M365Integration, text: "App (client) ID", loaded: "app-1", other: "app-2", secret: "Client secret", save: "Update connection", request: "POST /m365/connection" },
  { card: "SentinelOne", Card: SecurityIntegration, text: "s1-management-url", loaded: "https://s1.example.com", other: "https://s2.example.com", secret: "s1-api-token", save: "s1-save", request: "POST /s1/integration" },
  { card: "Huntress", Card: HuntressIntegration, text: "Account ID", loaded: "acc-1", other: "acc-2", secret: "API key", save: "Update", request: "POST /huntress/integration", also: [["API secret", "typed-too"]] },
  { card: "Pax8", Card: Pax8Integration, text: "pax8-name", loaded: "Pax8 prod", other: "Pax8 two", secret: "pax8-client-secret", save: "pax8-save", request: "POST /pax8/integration" },
  { card: "EDR connection", Card: EdrProvidersIntegration, text: "edr-connection-detection-interval", loaded: "", other: "15", save: "edr-connection-save", request: "PATCH /edr/connections/e-1" },
  { card: "EDR credentials", Card: EdrProvidersIntegration, open: "edr-connection-edit-credentials", text: "edr-connection-base-url", loaded: "", other: "https://edr.example.com", secret: "edr-connection-cred-apiKey", save: "edr-connection-save", request: "PATCH /edr/connections/e-1" },
  { card: "EDR, a new one", Card: EdrProvidersIntegration, open: "edr-providers-add", text: "edr-add-name", loaded: "", other: "Second", secret: "edr-add-cred-apiKey", save: "edr-add-submit", request: "POST /edr/connections" },
  { card: "Backup connection", Card: BackupProvidersIntegration, text: "backup-connection-name", loaded: "Cove prod", other: "Cove two", save: "backup-connection-save", request: "PATCH /backup/providers/connections/b-1" },
  { card: "Backup credentials", Card: BackupProvidersIntegration, open: "backup-connection-rotate", text: "backup-connection-partner-name", loaded: "", other: "Example MSP", secret: "backup-connection-password", also: [["backup-connection-username", "svc"]], save: "backup-connection-save", request: "PATCH /backup/providers/connections/b-1" },
  { card: "Backup, a new one", Card: BackupProvidersIntegration, open: "backup-providers-add", text: "backup-add-name", loaded: "", other: "Second", secret: "backup-add-password", also: [["backup-add-partner-name", "Example MSP"], ["backup-add-username", "svc"]], save: "backup-add-submit", request: "POST /backup/providers/connections" },
  { card: "Accounting, autopay fees", Card: () => <AccountingConnectionPanel provider="quickbooks" />, text: "autopay-accounting-fee-ref", loaded: "fee-item", other: "fee-two", save: "autopay-accounting-fee-save", request: "PATCH /accounting/quickbooks/settings" },
  { card: "Stripe", Card: StripePaymentsIntegration, text: "stripe-key-input", loaded: "", other: "typed-key", save: "stripe-key-save-button", request: "POST /partner/stripe-connect/key" },
];

describe.each(CASES)("$card", ({ Card, open, text, loaded, other, secret, save, request, also = [] }) => {
  const show = async () => {
    render(<PageWithGuard><Card /></PageWithGuard>);
    await settle();
    if (open) press(open);
  };
  const typeAll = () => {
    type(text, other);
    if (secret) type(secret, "typed-secret");
    for (const [field, value] of also) type(field, value);
  };

  it("asks after something was typed, and not when it was only opened or put back", async () => {
    await show();
    expect(asksBeforeLeaving()).toBe(false);
    type(text, other);
    expect(asksBeforeLeaving()).toBe(true);
    type(text, loaded);
    expect(asksBeforeLeaving()).toBe(false);
  });

  it.runIf(secret)("asks after a secret was typed, and not when it was taken out again", async () => {
    await show();
    type(secret!, "typed-secret");
    expect(asksBeforeLeaving()).toBe(true);
    type(secret!, "");
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("holds nothing after a save that worked", async () => {
    await show();
    typeAll();
    press(save);
    await settle();
    expect(fetchWithAuth.mock.calls.some(([url, init]) => `${init?.method} ${url}` === request)).toBe(true);
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("still holds it after a save that failed", async () => {
    server[request] = () => json({ error: "No" }, 400);
    await show();
    typeAll();
    press(save);
    await settle();
    expect(asksBeforeLeaving()).toBe(true);
  });
});

describe("after a save that worked, when the read behind it fails", () => {
  it.each(CASES.filter(({ card }) => ["Google Workspace", "Microsoft 365", "SentinelOne", "Huntress", "Backup connection", "EDR connection"].includes(card)))(
    "$card holds nothing",
    async ({ Card, text, other, secret, save, request, also = [] }) => {
      render(<PageWithGuard><Card /></PageWithGuard>);
      await settle();
      type(text, other);
      if (secret) type(secret, "typed-secret");
      for (const [field, value] of also) type(field, value);
      const worked = server[request]!;
      server[request] = (init) => {
        for (const key of Object.keys(server)) if (key.startsWith("GET ")) server[key] = () => json({ error: "busy" }, 500);
        return worked(init);
      };
      press(save);
      await settle();
      expect(asksBeforeLeaving()).toBe(false);
    },
  );
});

describe("other forms of these cards", () => {
  it("re-entering backup credentials after a save starts with what was kept, and asks nothing", async () => {
    render(<PageWithGuard><BackupProvidersIntegration /></PageWithGuard>);
    await settle();
    press("backup-connection-rotate");
    type("backup-connection-partner-name", "Example MSP");
    type("backup-connection-username", "svc");
    type("backup-connection-password", "typed-secret");
    press("backup-connection-save");
    await settle();
    press("backup-connection-rotate");
    expect(find("backup-connection-username").value).toBe("svc");
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("a cancelled form holds nothing", async () => {
    render(<PageWithGuard><EdrProvidersIntegration /></PageWithGuard>);
    await settle();
    press("edr-providers-add");
    type("edr-add-name", "Second");
    press("edr-add-cancel");
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("the income account chosen for the items", async () => {
    window.history.replaceState({}, "", "/integrations#quickbooks-items");
    render(<PageWithGuard><AccountingConnectionPanel provider="quickbooks" /></PageWithGuard>);
    await settle();
    press("quickbooks-mapping-load");
    await settle();
    expect(asksBeforeLeaving()).toBe(false);
    type("quickbooks-income-account-select", "income-2");
    expect(asksBeforeLeaving()).toBe(true);
    press("quickbooks-income-account-save");
    await settle();
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("the default accounts of the accounting settings", async () => {
    server["GET /accounting/xero/settings/options"] = () => json({ data: {
      organisation: { name: "Acme", isDemoCompany: false }, taxRates: [], bankAccounts: [],
      incomeAccounts: [{ ref: "200", label: "Sales", detail: null }, { ref: "201", label: "Services", detail: null }],
    } });
    const values = { defaultIncomeAccountRef: "200", defaultTaxCodeRef: null, defaultExemptTaxCodeRef: null, defaultPaymentAccountRef: null };
    render(<PageWithGuard><AccountingSettingsStep provider="xero" values={values} onSaved={() => {}} onUnauthorized={() => {}} /></PageWithGuard>);
    await settle();
    expect(asksBeforeLeaving()).toBe(false);
    type("xero-setting-defaultIncomeAccountRef", "201");
    expect(asksBeforeLeaving()).toBe(true);
    type("xero-setting-defaultIncomeAccountRef", "200");
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("the accounting record chosen for a customer and not confirmed", async () => {
    window.history.replaceState({}, "", "/integrations#quickbooks-customers");
    server["GET /accounting/quickbooks/mappings"] = () => json({ data: [{
      breezeEntityType: "org", breezeEntityId: "org-a", breezeDisplayName: "Acme", linkStatus: "suggested", syncStatus: "pending",
      proposedRemoteId: "r-1", proposedRemoteName: "Acme Ltd", confidence: "exact", lastError: null,
    }] });
    render(<PageWithGuard><AccountingConnectionPanel provider="quickbooks" /></PageWithGuard>);
    await settle();
    press("quickbooks-mapping-load");
    await settle();
    const choose = (id: string) => fireEvent.change(screen.getAllByTestId("quickbooks-mapping-remote-org-a")[0]!, { target: { value: id } });
    expect(asksBeforeLeaving()).toBe(false);
    choose("");
    expect(asksBeforeLeaving()).toBe(true);
    choose("r-1");
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("an address typed for another backup provider, whose field is gone, is not asked about", async () => {
    render(<PageWithGuard><BackupProvidersIntegration /></PageWithGuard>);
    await settle();
    press("backup-providers-add");
    type("backup-add-provider", "dropsuite");
    type("backup-add-base-url", "https://backup.example.com");
    expect(asksBeforeLeaving()).toBe(true);
    type("backup-add-provider", "cove");
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("the Pax8 name from before a disconnect is not typed text, and was put in by the card", async () => {
    server["GET /pax8/integration"] = () => json({ data: null, disconnected: { id: "x-1", name: "Pax8 prod", companies: 0, subscriptions: 0, links: 0 } });
    render(<PageWithGuard><Pax8Integration /></PageWithGuard>);
    await settle();
    expect(find("pax8-name").value).toBe("Pax8 prod");
    expect(asksBeforeLeaving()).toBe(false);
    type("pax8-name", "Pax8 two");
    expect(asksBeforeLeaving()).toBe(true);
  });

  it("the line that links a Pax8 subscription", async () => {
    server["GET /contracts"] = () => json({ data: [{ id: "c-1", name: "Managed", status: "active" }] });
    render(<PageWithGuard>
      <LinkSubscriptionPicker integrationId="x-1" subscription={{ id: "sub-1", orgId: "org-a", productName: "Mail", quantity: 1, unitPrice: "3.00" }} onDone={() => {}} onCancel={() => {}} />
    </PageWithGuard>);
    await settle();
    expect(asksBeforeLeaving()).toBe(false);
    type("pax8-link-contract", "c-1");
    expect(asksBeforeLeaving()).toBe(true);
    type("pax8-link-contract", "");
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe("Accounting: the status is read again, and the forms start over", () => {
  const show = async () => {
    render(<PageWithGuard><AccountingConnectionPanel provider="quickbooks" /></PageWithGuard>);
    await settle();
  };
  const reads = () => fetchWithAuth.mock.calls.filter(([url, init]) => url === "/accounting/quickbooks" && !init?.method).length;
  const fee = () => find("autopay-accounting-fee-ref");

  it("Refresh asks first when something is typed, and Cancel keeps it", async () => {
    await show();
    type("autopay-accounting-fee-ref", "fee-two");
    press("quickbooks-refresh");
    expect(screen.getByTestId("settings-discard-dialog")).toHaveTextContent("Refresh reads the connection again and discards what you entered but did not save.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    expect(fee()).toHaveValue("fee-two");
    expect(reads()).toBe(1);
    expect(asksBeforeLeaving()).toBe(true);

    press("quickbooks-refresh");
    press("settings-discard-confirm");
    await settle();
    expect(reads()).toBe(2);
    expect(fee()).toHaveValue("fee-item");
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("with nothing typed Refresh reads at once", async () => {
    await show();
    press("quickbooks-refresh");
    expect(screen.queryByTestId("settings-discard-dialog")).toBeNull();
    await settle();
    expect(reads()).toBe(2);
  });

  it("so does Retry after a refresh that failed", async () => {
    await show();
    const answer = server["GET /accounting/quickbooks"]!;
    server["GET /accounting/quickbooks"] = () => json({ error: "busy" }, 500);
    press("quickbooks-refresh");
    await settle();
    server["GET /accounting/quickbooks"] = answer;
    type("autopay-accounting-fee-ref", "fee-two");
    press("Retry");
    expect(screen.getByTestId("settings-discard-dialog")).toBeInTheDocument();
    press("settings-discard-confirm");
    await settle();
    expect(fee()).toHaveValue("fee-item");
    expect(screen.queryByTestId("quickbooks-refresh-failed")).toBeNull();
  });

  it("Refresh settings takes nothing away, so it does not ask", async () => {
    server["POST /accounting/quickbooks/settings/refresh"] = () => json({ homeCurrency: "GBP", multiCurrencyEnabled: true });
    await show();
    type("autopay-accounting-fee-ref", "fee-two");
    press("quickbooks-settings-refresh");
    await settle();
    expect(screen.queryByTestId("settings-discard-dialog")).toBeNull();
    expect(screen.getByTestId("quickbooks-home-currency")).toHaveTextContent("GBP");
    expect(fee()).toHaveValue("fee-two");
  });
});
