import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let scope: "system" | "partner" | "organization" | null = "partner";
const m365State = vi.hoisted(() => ({
  legacyEnabled: true,
  graphReadEnabled: true,
}));
const orgState = vi.hoisted(() => ({
  currentOrgId: "11111111-1111-4111-8111-111111111111" as string | null,
  jwtOrgId: null as string | null,
  organizations: [
    { id: "11111111-1111-4111-8111-111111111111", name: "Contoso Ltd" },
    { id: "22222222-2222-4222-8222-222222222222", name: "Fabrikam Inc" },
  ] as { id: string; name: string }[],
}));

// Mock authScope so we can drive the Distributors-tab scope gate.
vi.mock("../../lib/authScope", () => ({
  getJwtClaims: () => ({ scope, orgId: orgState.jwtOrgId, partnerId: "partner-1" }),
  useJwtClaims: () => ({ status: "resolved", claims: { scope, orgId: orgState.jwtOrgId, partnerId: "partner-1" } }),
  loginPathWithNext: () => "/login",
}));
// The QuickBooks sub-tab and panel are gated on `accounting:read`, and the
// Webhooks tab on `webhooks:read`. This suite covers tab/sub-tab wiring, so it
// holds both grants throughout; the negative branches live in
// IntegrationsPage.accountingPermissions.test.tsx and
// IntegrationsPage.webhooksPermissions.test.tsx.
vi.mock("../../lib/permissions", () => ({
  usePermissions: () => ({
    permissions: [
      { resource: "accounting", action: "read" },
      { resource: "webhooks", action: "read" },
    ],
    can: (resource: string, action: string) =>
      (resource === "accounting" || resource === "webhooks") && action === "read",
  }),
}));
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: (selector: (value: unknown) => unknown) =>
    selector({ currentOrgId: orgState.currentOrgId, organizations: orgState.organizations }),
}));

// Stub the heavy child panels so the test stays focused on tab/sub-tab wiring.
vi.mock("../webhooks/WebhooksPage", () => ({
  default: () => <div data-testid="stub-webhooks" />,
}));
vi.mock("../psa/PsaConnectionsPage", () => ({
  default: () => <div data-testid="stub-psa" />,
}));
vi.mock("./SecurityIntegration", () => ({
  default: () => <div data-testid="stub-security" />,
}));
vi.mock("./HuntressIntegration", () => ({
  default: () => <div data-testid="stub-huntress" />,
}));
vi.mock("./GoogleWorkspaceIntegration", () => ({
  default: () => <div data-testid="stub-google" />,
}));
vi.mock("./M365Integration", () => ({
  default: () => (
    <div data-testid="stub-m365" data-enabled={String(m365State.legacyEnabled)} />
  ),
}));
vi.mock("./M365CustomerGraphReadCard", () => ({
  M365_CUSTOMER_GRAPH_READ_CALLBACK_RESULTS: [
    "active",
    "degraded",
    "consent_expired",
    "consent_state_mismatch",
    "consent_cancelled",
    "conditional_access_blocked",
    "consent_provider_error",
    "user_consent_blocked",
    "admin_roles_claim_missing",
    "admin_role_required",
    "tenant_mismatch",
    "tenant_already_bound",
    "credential_unavailable",
    "identity_token_invalid",
    "application_token_invalid",
    "grant_reconciliation_unavailable",
    "grant_missing",
    "grant_unexpected",
    "manifest_stale",
    "organization_probe_failed",
    "executor_unavailable",
    "confirm-tenant",
  ],
  default: ({
    callbackResult,
    callbackRefreshKey,
  }: {
    callbackResult?: string | null;
    callbackRefreshKey?: number;
  }) => (
    <div
      data-testid="stub-customer-graph-read"
      data-enabled={String(m365State.graphReadEnabled)}
      data-callback-result={callbackResult ?? ""}
      data-callback-refresh-key={String(callbackRefreshKey ?? 0)}
    />
  ),
}));
vi.mock("./M365CustomerGraphActionsCard", () => ({
  M365_CUSTOMER_GRAPH_ACTIONS_CALLBACK_RESULTS: [
    "active",
    "degraded",
    "consent_expired",
    "consent_state_mismatch",
    "consent_cancelled",
    "conditional_access_blocked",
    "consent_provider_error",
    "user_consent_blocked",
    "admin_roles_claim_missing",
    "admin_role_required",
    "tenant_mismatch",
    "tenant_already_bound",
    "credential_unavailable",
    "identity_token_invalid",
    "application_token_invalid",
    "grant_missing",
    "grant_unexpected",
    "manifest_stale",
    "organization_probe_failed",
    "executor_unavailable",
    "confirm-tenant",
  ],
  default: ({
    callbackResult,
    callbackRefreshKey,
  }: {
    callbackResult?: string | null;
    callbackRefreshKey?: number;
  }) => (
    <div
      data-testid="stub-customer-graph-actions"
      data-callback-result={callbackResult ?? ""}
      data-callback-refresh-key={String(callbackRefreshKey ?? 0)}
    />
  ),
}));
vi.mock("./M365ActionsStaleManifestTable", () => ({
  default: () => <div data-testid="m365-stale-manifest-table" />,
}));
vi.mock("./Pax8Integration", () => ({
  default: () => <div data-testid="stub-pax8" />,
}));
vi.mock("../settings/TdSynnexCatalogPanel", () => ({
  default: () => <div data-testid="stub-tdsynnex" />,
}));
vi.mock("../settings/TdSynnexEcExpressPanel", () => ({
  default: () => <div data-testid="stub-tdsynnex-ec" />,
}));
vi.mock("./StripePaymentsIntegration", () => ({
  default: () => <div data-testid="stub-stripe-payments" />,
}));
vi.mock("./BackupProvidersIntegration", () => ({
  default: () => <div data-testid="stub-backup" />,
}));

// The Accounting tab hosts the QuickBooks mapping workbench, which owns a
// NESTED tab hash (#quickbooks-customers / #quickbooks-items) inside the page's
// own hash. Render the REAL workbench behind a stubbed AccountingConnectionPanel
// so the nested-hash contract is exercised end to end rather than re-implemented
// in the test.
vi.mock("./AccountingConnectionPanel", async () => {
  const { default: AccountingMappingWorkbench } = await import(
    "./AccountingMappingWorkbench"
  );
  return {
    default: ({
      provider,
      onConnectionChanged,
    }: {
      provider: "quickbooks" | "xero";
      onConnectionChanged?: () => void;
    }) => (
      <div data-testid={`stub-${provider}`}>
        <button
          type="button"
          data-testid={`stub-${provider}-connection-changed`}
          onClick={() => onConnectionChanged?.()}
        />
        <AccountingMappingWorkbench provider={provider} defaultIncomeAccountRef="income-1" />
      </div>
    ),
  };
});
const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
vi.mock("../../stores/auth", async (importActual) => ({
  ...(await importActual<typeof import("../../stores/auth")>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args),
}));

// Capture the help-panel open() call so we can assert the per-tab docs link
// resolves to the right dedicated doc page. rebaseDocsUrl is a pass-through here.
const { openMock } = vi.hoisted(() => ({ openMock: vi.fn() }));
vi.mock("../../stores/helpStore", () => ({
  useHelpStore: { getState: () => ({ open: openMock }) },
  rebaseDocsUrl: (url: string) => url,
}));

import IntegrationsPage from "./IntegrationsPage";
import { orgSwitchKeptHash } from "../../lib/orgSwitch";
import { giveTabsRoom } from "../../testUtils/tabWidths";

// Entries in the page's navigation list (desktop). The select that replaces it
// below md carries the same entries.
const navLink = (name: string | RegExp) =>
  within(screen.getByTestId("integrations-nav")).getByRole("link", { name });
const queryNavLink = (name: string | RegExp) =>
  within(screen.getByTestId("integrations-nav")).queryByRole("link", { name });

const PUBLIC_RESULTS = [
  "active",
  "degraded",
  "consent_expired",
  "consent_state_mismatch",
  "consent_cancelled",
  "conditional_access_blocked",
  "consent_provider_error",
  "user_consent_blocked",
  "admin_roles_claim_missing",
  "admin_role_required",
  "tenant_mismatch",
  "tenant_already_bound",
  "credential_unavailable",
  "identity_token_invalid",
  "application_token_invalid",
  "grant_reconciliation_unavailable",
  "grant_missing",
  "grant_unexpected",
  "manifest_stale",
  "organization_probe_failed",
  "executor_unavailable",
  // W03: the identity callback parks at the confirm-tenant interstitial.
  "confirm-tenant",
] as const;

giveTabsRoom();

describe("IntegrationsPage — M365 coexistence", () => {
  beforeEach(() => {
    scope = "partner";
    m365State.legacyEnabled = true;
    m365State.graphReadEnabled = true;
    window.history.replaceState({}, "", "/integrations#m365");
  });

  it.each([
    [false, true],
    [true, false],
    [true, true],
    [false, false],
  ])("mounts legacy=%s and Customer Graph Read=%s together in the Microsoft 365 tenant section", (legacyEnabled, graphReadEnabled) => {
    m365State.legacyEnabled = legacyEnabled;
    m365State.graphReadEnabled = graphReadEnabled;
    render(<IntegrationsPage />);

    // Ordering between them is the section's job (M365TenantSection.test.tsx);
    // the page's job is to mount all three connection paths in that section.
    const section = screen.getByTestId("m365-tenant-section");
    const legacy = screen.getByTestId("stub-m365");
    const graphRead = screen.getByTestId("stub-customer-graph-read");
    expect(legacy).toHaveAttribute("data-enabled", String(legacyEnabled));
    expect(graphRead).toHaveAttribute("data-enabled", String(graphReadEnabled));
    expect(section).toContainElement(legacy);
    expect(section).toContainElement(graphRead);
    expect(section).toContainElement(screen.getByTestId("stub-customer-graph-actions"));
  });
});

describe("IntegrationsPage — M365 stale-manifest re-consent table mount", () => {
  beforeEach(() => {
    scope = "partner";
    window.history.replaceState({}, "", "/integrations#m365");
  });

  it("mounts the table for a partner-scoped session", () => {
    render(<IntegrationsPage />);
    expect(screen.getByTestId("m365-stale-manifest-table")).toBeInTheDocument();
  });

  it("does not mount the table for an organization-scoped session", () => {
    scope = "organization";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("m365-tenant-section")).toBeInTheDocument();
    expect(screen.queryByTestId("m365-stale-manifest-table")).not.toBeInTheDocument();
  });

  it("keeps the Microsoft 365 section selected for the table's row-selection hash", () => {
    window.history.replaceState({}, "", "/integrations#m365-reconsent-11111111-1111-4111-8111-111111111111");
    render(<IntegrationsPage />);
    expect(screen.getByTestId("m365-tenant-section")).toBeInTheDocument();
    expect(screen.getByTestId("m365-stale-manifest-table")).toBeInTheDocument();
  });
});

// #9954: the scope bar's "Change" opens the header org switcher, whose switch
// re-renders the page in place. The page asks the switch to keep the entry the
// user is on — the entry, never a row or a one-shot callback result.
describe("IntegrationsPage — keeps the selected entry across an org switch (#9954)", () => {
  beforeEach(() => {
    scope = "partner";
  });

  it("offers the selected entry's hash, following the user's clicks", () => {
    window.history.replaceState({}, "", "/integrations#m365");
    const { unmount } = render(<IntegrationsPage />);
    expect(orgSwitchKeptHash()).toBe("m365");

    fireEvent.click(navLink(/PSA/i));
    expect(orgSwitchKeptHash()).toBe("psa");

    unmount();
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it("offers the entry, not the re-consent row a hash selected", () => {
    window.history.replaceState({}, "", "/integrations#m365-reconsent-11111111-1111-4111-8111-111111111111");
    render(<IntegrationsPage />);
    expect(orgSwitchKeptHash()).toBe("m365");
  });

  it("offers the entry, not a Microsoft consent callback result", () => {
    window.history.replaceState({}, "", "/integrations#m365/customer-graph-read/active");
    render(<IntegrationsPage />);
    expect(orgSwitchKeptHash()).toBe("m365");
  });
});

describe("IntegrationsPage — Customer Graph Read callback fragment", () => {
  beforeEach(() => {
    scope = "partner";
    orgState.currentOrgId = "11111111-1111-4111-8111-111111111111";
    orgState.jwtOrgId = null;
    window.history.replaceState({}, "", "/integrations?org=org-1#m365");
  });

  it.each(PUBLIC_RESULTS)("captures %s, selects M365, and consumes the fragment", (result) => {
    window.history.replaceState(
      {},
      "",
      `/integrations?org=org-1#m365/customer-graph-read/${result}`,
    );
    render(<IntegrationsPage />);

    expect(screen.getByTestId("stub-customer-graph-read")).toHaveAttribute(
      "data-callback-result",
      result,
    );
    expect(window.location.pathname).toBe("/integrations");
    expect(window.location.search).toBe("?org=org-1");
    expect(window.location.hash).toBe("#m365");
  });

  it("normalizes an unknown result without passing it to the UI", () => {
    window.history.replaceState(
      {},
      "",
      "/integrations?org=org-1#m365/customer-graph-read/provider_error%3Fcode%3Draw-token%26tenant%3Dsecret",
    );
    render(<IntegrationsPage />);

    expect(screen.getByTestId("stub-customer-graph-read")).toHaveAttribute(
      "data-callback-result",
      "",
    );
    expect(document.body).not.toHaveTextContent(/provider_error|raw-token|tenant=secret/i);
    expect(window.location.pathname).toBe("/integrations");
    expect(window.location.search).toBe("?org=org-1");
    expect(window.location.hash).toBe("#m365");
  });

  it("replaces callback state on hashchange and clears stale results on ordinary history entries", () => {
    render(<IntegrationsPage />);
    const graphRead = screen.getByTestId("stub-customer-graph-read");
    expect(graphRead).toHaveAttribute("data-callback-result", "");

    window.history.replaceState({}, "", "/integrations?org=org-1#m365/customer-graph-read/active");
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(graphRead).toHaveAttribute("data-callback-result", "active");
    expect(window.location.hash).toBe("#m365");

    window.history.replaceState({}, "", "/integrations?org=org-1#psa");
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(screen.getByTestId("stub-psa")).toBeInTheDocument();

    window.history.replaceState({}, "", "/integrations?org=org-1#m365");
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(screen.getByTestId("stub-customer-graph-read")).toHaveAttribute(
      "data-callback-result",
      "",
    );
  });

  it("clears an Org A result on an Org B switch and scopes the next callback to B", () => {
    window.history.replaceState(
      {},
      "",
      "/integrations?org=org-a#m365/customer-graph-read/active",
    );
    const view = render(<IntegrationsPage />);
    expect(screen.getByTestId("stub-customer-graph-read")).toHaveAttribute(
      "data-callback-result",
      "active",
    );

    orgState.currentOrgId = "22222222-2222-4222-8222-222222222222";
    view.rerender(<IntegrationsPage />);
    expect(screen.getByTestId("stub-customer-graph-read")).toHaveAttribute(
      "data-callback-result",
      "",
    );

    window.history.replaceState(
      {},
      "",
      "/integrations?org=org-b#m365/customer-graph-read/degraded",
    );
    fireEvent(window, new HashChangeEvent("hashchange"));
    const graphRead = screen.getByTestId("stub-customer-graph-read");
    expect(graphRead).toHaveAttribute("data-callback-result", "degraded");
    expect(graphRead).toHaveAttribute("data-callback-refresh-key", "2");
  });

  it("normalizes and refreshes without showing an unscoped partner callback result", () => {
    orgState.currentOrgId = null;
    scope = "partner";
    orgState.jwtOrgId = "11111111-1111-4111-8111-111111111111";
    window.history.replaceState(
      {},
      "",
      "/integrations?org=org-a#m365/customer-graph-read/active",
    );

    render(<IntegrationsPage />);

    const graphRead = screen.getByTestId("stub-customer-graph-read");
    expect(graphRead).toHaveAttribute("data-callback-result", "");
    expect(graphRead).toHaveAttribute("data-callback-refresh-key", "1");
    expect(window.location.hash).toBe("#m365");
  });

  // #6684: a real return from Microsoft is a full page LOAD at the callback
  // hash — the org store hasn't hydrated yet, so callbackOrgId is null on the
  // very first render and only resolves a tick later. The hash-consuming
  // effect must not permanently drop the captured result just because it ran
  // once before the org id was known.
  it("keeps the captured result when the org id resolves after the first render (cold load)", () => {
    orgState.currentOrgId = null;
    window.history.replaceState(
      {},
      "",
      "/integrations?org=org-1#m365/customer-graph-read/active",
    );

    const view = render(<IntegrationsPage />);

    // The hash is consumed (rewritten) immediately, before the org id is known.
    expect(window.location.hash).toBe("#m365");

    // Org id resolves on a later render (e.g. the org store hydrates).
    orgState.currentOrgId = "11111111-1111-4111-8111-111111111111";
    view.rerender(<IntegrationsPage />);

    expect(screen.getByTestId("stub-customer-graph-read")).toHaveAttribute(
      "data-callback-result",
      "active",
    );
  });

  // Same fix, sibling state (customerGraphActionsCallback) and sibling hash
  // prefix (m365/customer-graph-actions/) — the two blocks in the effects are
  // hand-duplicated, so this guards against a copy-paste slip in the actions
  // branch reintroducing #6684 on that path only.
  it("keeps the captured actions-callback result when the org id resolves after the first render (cold load)", () => {
    orgState.currentOrgId = null;
    window.history.replaceState(
      {},
      "",
      "/integrations?org=org-1#m365/customer-graph-actions/active",
    );

    const view = render(<IntegrationsPage />);

    expect(window.location.hash).toBe("#m365");

    orgState.currentOrgId = "11111111-1111-4111-8111-111111111111";
    view.rerender(<IntegrationsPage />);

    expect(screen.getByTestId("stub-customer-graph-actions")).toHaveAttribute(
      "data-callback-result",
      "active",
    );
  });

  it("captures the actions confirm-tenant interstitial and consumes the fragment", () => {
    window.history.replaceState({}, "", "/integrations?org=org-1#m365/customer-graph-actions/confirm-tenant");
    render(<IntegrationsPage />);

    expect(screen.getByTestId("stub-customer-graph-actions")).toHaveAttribute(
      "data-callback-result",
      "confirm-tenant",
    );
    expect(window.location.hash).toBe("#m365");
  });

  it("uses the JWT organization fallback only for an organization-scoped session", () => {
    orgState.currentOrgId = null;
    scope = "organization";
    orgState.jwtOrgId = "11111111-1111-4111-8111-111111111111";
    window.history.replaceState(
      {},
      "",
      "/integrations?org=org-a#m365/customer-graph-read/active",
    );

    render(<IntegrationsPage />);

    expect(screen.getByTestId("stub-customer-graph-read")).toHaveAttribute(
      "data-callback-result",
      "active",
    );
  });
});

describe("IntegrationsPage — Distributors tab", () => {
  beforeEach(() => {
    scope = "partner";
    // Tab clicks now persist to window.location.hash, so reset it between tests
    // to keep them isolated (a leaked #tdsynnex-ec would pre-select this tab).
    window.location.hash = "";
  });
  afterEach(() => {
    window.location.hash = "";
  });

  it("lists each distributor under a Distributors group", () => {
    render(<IntegrationsPage />);
    expect(within(screen.getByTestId("integrations-nav")).getByText("Distributors")).toBeTruthy();
    expect(navLink("Pax8")).toBeTruthy();
    expect(navLink("TD SYNNEX EC Express")).toBeTruthy();
    expect(navLink("TD SYNNEX SFTP")).toBeTruthy();
  });

  it("renders Pax8 by default and TD SYNNEX EC Express when its entry is selected (partner scope)", () => {
    window.location.hash = "#distributors";
    render(<IntegrationsPage />);

    // pax8 is the default sub-tab
    expect(screen.getByTestId("stub-pax8")).toBeTruthy();
    expect(screen.queryByTestId("stub-tdsynnex-ec")).toBeNull();

    // The legacy Digital Bridge "TD SYNNEX" tab is hidden; EC Express
    // is the surfaced TD SYNNEX connector.
    expect(queryNavLink("TD SYNNEX")).toBeNull();
    expect(screen.queryByTestId("stub-tdsynnex")).toBeNull();

    fireEvent.click(navLink("TD SYNNEX EC Express"));
    expect(screen.getByTestId("stub-tdsynnex-ec")).toBeTruthy();
    expect(screen.queryByTestId("stub-pax8")).toBeNull();
  });

  it("lets a system-scope user use the Distributors tab", () => {
    scope = "system";
    render(<IntegrationsPage />);
    fireEvent.click(navLink("Pax8"));
    expect(screen.getByTestId("stub-pax8")).toBeTruthy();
    expect(screen.queryByTestId("distributors-org-scope")).toBeNull();
  });

  it("gates the Distributors tab for org-scope users with a partner-only message", () => {
    scope = "organization";
    render(<IntegrationsPage />);
    fireEvent.click(navLink("Distributors"));

    expect(screen.getByTestId("distributors-org-scope")).toBeTruthy();
    // No panels and no per-distributor entries for org-scope users.
    expect(screen.queryByTestId("stub-pax8")).toBeNull();
    expect(screen.queryByTestId("stub-tdsynnex")).toBeNull();
    expect(queryNavLink("Pax8")).toBeNull();
  });
});

// The 5 legacy /settings/integrations/* routes 301-redirect here with a hash
// (#psa, #security, #huntress). This is the contract that makes
// those redirects land on the right tab — guard it so a refactor of `tabs` or
// the hash initializer doesn't silently send every old bookmark to Webhooks.
describe("IntegrationsPage — URL hash deep-linking", () => {
  beforeEach(() => {
    scope = "partner";
    window.location.hash = "";
  });
  afterEach(() => {
    window.location.hash = "";
  });

  it("selects a top-level tab from the hash (#psa)", () => {
    window.location.hash = "#psa";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("stub-psa")).toBeTruthy();
    expect(screen.queryByTestId("stub-webhooks")).toBeNull();
  });

  it("selects the Security tab (default SentinelOne sub-tab) from #security", () => {
    window.location.hash = "#security";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("stub-security")).toBeTruthy();
    expect(screen.queryByTestId("stub-huntress")).toBeNull();
  });

  it("activates the Security tab AND Huntress sub-tab from the #huntress sub-tab hash", () => {
    window.location.hash = "#huntress";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("stub-huntress")).toBeTruthy();
    expect(screen.queryByTestId("stub-security")).toBeNull();
  });

  it("falls back to the connection-health overview when the hash is unknown", () => {
    window.location.hash = "#bogus";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("connection-health-loading")).toBeTruthy();
    expect(screen.queryByTestId("stub-webhooks")).toBeNull();
    expect(screen.queryByTestId("stub-psa")).toBeNull();
  });

  it("lists Google Workspace and Microsoft 365 by name under 'Cloud tenants'", () => {
    render(<IntegrationsPage />);
    expect(within(screen.getByTestId("integrations-nav")).getByText("Cloud tenants")).toBeTruthy();
    // Beta tag: the link's accessible name carries "(Beta)" for screen readers.
    expect(navLink(/^Google Workspace\s*\(Beta\)$/)).toBeTruthy();
    expect(navLink(/^Microsoft 365\s*\(Beta\)$/)).toBeTruthy();
    expect(queryNavLink("Identity")).toBeNull();
  });

  it("tags only the Beta integrations in the nav", () => {
    render(<IntegrationsPage />);
    const nav = within(screen.getByTestId("integrations-nav"));
    expect(nav.getByTestId("maturity-badge-google_workspace")).toBeTruthy();
    expect(nav.getByTestId("maturity-badge-m365")).toBeTruthy();
    expect(nav.getByTestId("maturity-badge-edr_framework")).toBeTruthy();
    // SentinelOne, Huntress, PSA and Backup carry no tag.
    expect(nav.queryAllByTestId(/^maturity-badge-/)).toHaveLength(3);
  });

  it.each(["#cloud-tenants", "#identity"])(
    "opens the Cloud tenants tab (default Google sub-tab) from %s",
    (hash) => {
      window.location.hash = hash;
      render(<IntegrationsPage />);
      expect(screen.getByTestId("stub-google")).toBeTruthy();
      expect(screen.queryByTestId("stub-m365")).toBeNull();
      expect(screen.queryByTestId("stub-webhooks")).toBeNull();
    },
  );

  it("keeps the #google and #m365 sub-tab deep links on the Cloud tenants tab", () => {
    window.location.hash = "#m365";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("stub-m365")).toBeTruthy();
    expect(screen.getByTestId("stub-customer-graph-read")).toBeTruthy();
    expect(screen.getByTestId("stub-customer-graph-actions")).toBeTruthy();

    window.location.hash = "#google";
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(screen.getByTestId("stub-google")).toBeTruthy();
    expect(screen.queryByTestId("stub-m365")).toBeNull();
  });

  it.each([
    "#m365/customer-graph-read/active",
    "#m365/customer-graph-actions/active",
  ])("opens Cloud tenants → Microsoft 365 from the consent callback %s", (hash) => {
    window.location.hash = hash;
    render(<IntegrationsPage />);
    expect(screen.getByTestId("stub-m365")).toBeTruthy();
    expect(screen.getByTestId("stub-customer-graph-read")).toBeTruthy();
    expect(screen.getByTestId("stub-customer-graph-actions")).toBeTruthy();
    expect(window.location.hash).toBe("#m365");
  });

  it("lets a valid hash override the initialTab prop", () => {
    window.location.hash = "#psa";
    render(<IntegrationsPage initialTab="security" />);
    expect(screen.getByTestId("stub-psa")).toBeTruthy();
    expect(screen.queryByTestId("stub-security")).toBeNull();
  });
});

// Clicking a tab must now write the URL hash so the tab is deep-linkable and
// survives a reload, and an external hash change (back/forward) must re-sync the
// active tab. This is the other half of the deep-link contract above.
describe("IntegrationsPage — writing & syncing the URL hash", () => {
  beforeEach(() => {
    scope = "partner";
    window.location.hash = "";
  });
  afterEach(() => {
    window.location.hash = "";
  });

  it("writes the tab id to the hash when a top-level tab is clicked", () => {
    render(<IntegrationsPage />);
    fireEvent.click(navLink("PSA"));
    expect(window.location.hash).toBe("#psa");
    expect(navLink("PSA")).toHaveAttribute("aria-current", "page");
  });

  it("writes #google when Google Workspace is selected and keeps the Cloud tenants docs page", () => {
    openMock.mockClear();
    render(<IntegrationsPage />);
    fireEvent.click(navLink(/^Google Workspace\s*\(Beta\)$/));
    expect(window.location.hash).toBe("#google");
    expect(screen.getByTestId("stub-google")).toBeTruthy();
    fireEvent.click(screen.getByTestId("integrations-docs-link"));
    expect(openMock).toHaveBeenLastCalledWith(
      "https://docs.breezermm.com/features/identity-integrations/",
    );
  });

  it("writes the sub-tab id to the hash when a sub-tab is clicked", () => {
    render(<IntegrationsPage />);
    fireEvent.click(navLink("Huntress"));
    expect(window.location.hash).toBe("#huntress");
    expect(screen.getByTestId("stub-huntress")).toBeTruthy();
  });

  it("re-syncs the active tab when the hash changes externally (back/forward)", () => {
    render(<IntegrationsPage />);
    expect(screen.queryByTestId("stub-psa")).toBeNull();

    window.location.hash = "#psa";
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(screen.getByTestId("stub-psa")).toBeTruthy();
    expect(screen.queryByTestId("stub-webhooks")).toBeNull();
  });
});

// The per-tab "View documentation" link opens the help panel to the dedicated
// doc page for whichever tab is active.
describe("IntegrationsPage — per-tab documentation link", () => {
  beforeEach(() => {
    scope = "partner";
    window.location.hash = "";
    openMock.mockClear();
  });
  afterEach(() => {
    window.location.hash = "";
  });

  it("opens the active tab's dedicated doc page", () => {
    render(<IntegrationsPage />);
    // The default view is the connection-health overview.
    fireEvent.click(screen.getByTestId("integrations-docs-link"));
    expect(openMock).toHaveBeenLastCalledWith(
      "https://docs.breezermm.com/features/integrations/",
    );

    // Switching entries points the link at that tab's doc.
    fireEvent.click(navLink("SentinelOne"));
    fireEvent.click(screen.getByTestId("integrations-docs-link"));
    expect(openMock).toHaveBeenLastCalledWith(
      "https://docs.breezermm.com/features/edr-integrations/",
    );

    fireEvent.click(navLink(/UniFi/i));
    fireEvent.click(screen.getByTestId("integrations-docs-link"));
    expect(openMock).toHaveBeenLastCalledWith(
      "https://docs.breezermm.com/features/unifi-integration/",
    );
  });

  it("renders the Backup tab from the #backup deep link", async () => {
    window.location.hash = "#backup";
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-backup")).toBeInTheDocument();
  });

  it("opens the backup docs page from the Backup tab", async () => {
    window.location.hash = "#backup";
    render(<IntegrationsPage />);
    await screen.findByTestId("stub-backup");
    fireEvent.click(screen.getByTestId("integrations-docs-link"));
    expect(openMock).toHaveBeenCalledWith(expect.stringContaining("/features/backup-provider-integrations/"));
  });
});

// Regression: the workbench's nested Customers/Items hash must not knock the
// page off the Accounting tab. Clicking "Items" writes #quickbooks-items, which
// the page's hash router used to treat as an unknown tab and fall back to
// Webhooks — making the Items tab unreachable (reproduced on prod v0.110.0).
const ALL_CAPS = { connect: true, mapping: true, customerImport: true, invoicePush: true, paymentPull: true, paymentPush: true };
// GET /accounting/providers (Xero W01): the Accounting tab renders a provider's
// card and panel only when the instance has it configured.
const PROVIDERS_QBO_ONLY = {
  data: [
    { id: "quickbooks", displayName: "QuickBooks", configured: true, capabilities: ALL_CAPS },
    { id: "xero", displayName: "Xero", configured: false, capabilities: ALL_CAPS },
  ],
  activeConnection: null,
};
const PROVIDERS_BOTH = {
  data: PROVIDERS_QBO_ONLY.data.map((p) => ({ ...p, configured: true })),
  activeConnection: null,
};
let providersBody: unknown = PROVIDERS_QBO_ONLY;
let providersStatus = 200;

describe("IntegrationsPage — nested QuickBooks workbench hash", () => {
  beforeEach(() => {
    scope = "partner";
    orgState.currentOrgId = null;
    orgState.jwtOrgId = null;
    fetchWithAuthMock.mockReset();
    providersBody = PROVIDERS_QBO_ONLY;
    providersStatus = 200;
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url === "/accounting/providers") {
        return Promise.resolve(
          new Response(JSON.stringify(providersBody), { status: providersStatus }),
        );
      }
      const body = url.includes("income-accounts")
        ? { data: [{ id: "income-1", displayName: "Sales" }] }
        : {
            data: [
              {
                breezeEntityType: "catalog_item",
                breezeEntityId: "33333333-3333-4333-8333-333333333333",
                breezeDisplayName: "Monthly Support",
                remoteEntityType: "Item",
                proposedRemoteId: null,
                proposedRemoteName: null,
                confidence: "none",
                linkStatus: "suggested",
                syncStatus: "pending",
                lastError: null,
              },
            ],
          };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });
    window.history.replaceState({}, "", "/integrations#accounting");
  });
  afterEach(() => {
    window.history.replaceState({}, "", "/integrations");
  });

  it("stays on the Accounting tab when the workbench Items tab is clicked", async () => {
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("quickbooks-mapping-workbench")).toBeTruthy();

    fireEvent.click(screen.getByTestId("quickbooks-mapping-tab-items"));
    // jsdom does not fire hashchange for a scripted hash write.
    fireEvent(window, new HashChangeEvent("hashchange"));

    // The page must still be showing Accounting/QuickBooks, not Webhooks.
    expect(screen.queryByTestId("stub-webhooks")).toBeNull();
    expect(screen.getByTestId("stub-quickbooks")).toBeTruthy();
    expect(
      screen.getByTestId("quickbooks-mapping-tab-items").getAttribute("aria-selected"),
    ).toBe("true");

    // ...and the Items mapping table loads inside it.
    fireEvent.click(screen.getByTestId("quickbooks-mapping-load"));
    await waitFor(() =>
      expect(screen.getByTestId("quickbooks-mapping-table")).toBeTruthy(),
    );
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      "/accounting/quickbooks/mappings?entityType=catalog_item",
    );
  });

  it("deep-links straight to the workbench Items tab", async () => {
    window.history.replaceState({}, "", "/integrations#quickbooks-items");
    render(<IntegrationsPage />);
    expect(screen.queryByTestId("stub-webhooks")).toBeNull();
    expect(await screen.findByTestId("stub-quickbooks")).toBeTruthy();
    expect(
      screen.getByTestId("quickbooks-mapping-tab-items").getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("keeps the #quickbooks sub-tab deep link on Customers", async () => {
    window.history.replaceState({}, "", "/integrations#quickbooks");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-quickbooks")).toBeTruthy();
    expect(
      screen.getByTestId("quickbooks-mapping-tab-customers").getAttribute("aria-selected"),
    ).toBe("true");
  });
});

describe("IntegrationsPage — accounting provider cards (Xero W01)", () => {
  beforeEach(() => {
    scope = "partner";
    orgState.currentOrgId = null;
    orgState.jwtOrgId = null;
    fetchWithAuthMock.mockReset();
    providersBody = PROVIDERS_QBO_ONLY;
    providersStatus = 200;
    fetchWithAuthMock.mockImplementation((url: string) =>
      Promise.resolve(
        url === "/accounting/providers"
          ? new Response(JSON.stringify(providersBody), { status: providersStatus })
          : new Response(JSON.stringify({ data: [] }), { status: 200 }),
      ),
    );
    window.history.replaceState({}, "", "/integrations#accounting");
  });
  afterEach(() => {
    window.history.replaceState({}, "", "/integrations");
  });

  it("renders one card per configured provider and the QuickBooks panel by default", async () => {
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("accounting-provider-card-quickbooks")).toBeTruthy();
    expect(screen.queryByTestId("accounting-provider-card-xero")).toBeNull();
    expect(await screen.findByTestId("stub-quickbooks")).toBeTruthy();
    // Stripe payments is its own entry, not a card among the bookkeeping
    // providers, and the two are peers rather than a group named after one.
    expect(within(screen.getByTestId("integrations-nav")).getAllByText("Accounting")).toHaveLength(1);
    fireEvent.click(navLink(/payments/i));
    expect(await screen.findByTestId("stub-stripe-payments")).toBeTruthy();
    expect(screen.queryByTestId("stub-quickbooks")).toBeNull();
    expect(screen.queryByTestId("accounting-provider-card-quickbooks")).toBeNull();
    expect(window.location.hash).toBe("#stripe");
  });

  // The lists inside a panel keep their search, order and page behind the key of the entry.
  it.each([
    ["#quickbooks&q=acme&page=2", "stub-quickbooks"],
    ["#xero&q=acme", "stub-xero"],
    ["#accounting&sort=name", "stub-quickbooks"],
    ["#distributors&companies.size=50&companies.q=acme", "stub-pax8"],
    ["#pax8&companies.q=acme", "stub-pax8"],
  ])("opens the panel of %s, as the link without the state of its lists does", async (hash, panel) => {
    providersBody = PROVIDERS_BOTH;
    window.history.replaceState({}, "", `/integrations${hash}`);
    render(<IntegrationsPage />);
    expect(await screen.findByTestId(panel)).toBeTruthy();
    expect(window.location.hash).toBe(hash);
  });

  it("does not open an unconfigured provider's panel through its hash", async () => {
    window.history.replaceState({}, "", "/integrations#xero");
    render(<IntegrationsPage />);
    // Still on the Accounting tab (the card row renders), but no Xero panel.
    expect(await screen.findByTestId("accounting-provider-card-quickbooks")).toBeTruthy();
    expect(screen.queryByTestId("stub-xero")).toBeNull();
    expect(screen.queryByTestId("stub-webhooks")).toBeNull();
  });

  it("does not open an unconfigured provider's nested hash either", async () => {
    window.history.replaceState({}, "", "/integrations#xero-items");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("accounting-provider-card-quickbooks")).toBeTruthy();
    expect(screen.queryByTestId("stub-xero")).toBeNull();
  });

  it("opens a configured provider's panel from its hash and from its card", async () => {
    providersBody = PROVIDERS_BOTH;
    window.history.replaceState({}, "", "/integrations#xero");
    const { unmount } = render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-xero")).toBeTruthy();
    expect(screen.queryByTestId("stub-quickbooks")).toBeNull();
    unmount();

    window.history.replaceState({}, "", "/integrations#accounting");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-quickbooks")).toBeTruthy();
    fireEvent.click(screen.getByTestId("accounting-provider-card-xero"));
    expect(await screen.findByTestId("stub-xero")).toBeTruthy();
    expect(window.location.hash).toBe("#xero");
  });

  it("selects the provider an OAuth return names, so its panel can report the result", async () => {
    providersBody = PROVIDERS_BOTH;
    window.history.replaceState({}, "", "/integrations?accounting=xero&error=provider_conflict#accounting");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-xero")).toBeTruthy();
  });

  it("says so when the provider list cannot be loaded instead of rendering a blank tab", async () => {
    providersStatus = 500;
    providersBody = { error: "boom" };
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("accounting-providers-error")).toBeTruthy();
    expect(screen.queryByTestId("stub-quickbooks")).toBeNull();
  });

  it("reads the provider list again with Retry, and then shows the provider", async () => {
    providersStatus = 500;
    const good = providersBody;
    providersBody = { error: "boom" };
    render(<IntegrationsPage />);
    const error = await screen.findByTestId("accounting-providers-error");
    expect(error.textContent).not.toMatch(/Refresh the page/);
    providersStatus = 200;
    providersBody = good;
    fireEvent.click(screen.getByTestId("accounting-providers-error-retry"));
    expect(await screen.findByTestId("stub-quickbooks")).toBeTruthy();
    expect(screen.queryByTestId("accounting-providers-error")).toBeNull();
  });

  it("offers Retry again when the provider list fails once more", async () => {
    providersStatus = 500;
    providersBody = { error: "boom" };
    render(<IntegrationsPage />);
    fireEvent.click(await screen.findByTestId("accounting-providers-error-retry"));
    expect(screen.queryByTestId("accounting-providers-error")).toBeNull();
    expect(await screen.findByTestId("accounting-providers-error-retry")).toBeTruthy();
  });

  it("re-fetches the provider list when the panel reports a connection change", async () => {
    render(<IntegrationsPage />);
    await screen.findByTestId("stub-quickbooks");
    const callsBefore = fetchWithAuthMock.mock.calls.filter(
      (c) => c[0] === "/accounting/providers",
    ).length;
    fireEvent.click(screen.getByTestId("stub-quickbooks-connection-changed"));
    await waitFor(() => {
      const callsAfter = fetchWithAuthMock.mock.calls.filter(
        (c) => c[0] === "/accounting/providers",
      ).length;
      expect(callsAfter).toBe(callsBefore + 1);
    });
  });
});

describe("IntegrationsPage — bare #accounting auto-picks the connected provider (Xero W02c 11b)", () => {
  beforeEach(() => {
    scope = "partner";
    orgState.currentOrgId = null;
    orgState.jwtOrgId = null;
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation((url: string) =>
      Promise.resolve(
        url === "/accounting/providers"
          ? new Response(JSON.stringify(providersBody), { status: providersStatus })
          : new Response(JSON.stringify({ data: [] }), { status: 200 }),
      ),
    );
  });
  afterEach(() => {
    window.history.replaceState({}, "", "/integrations");
  });

  it("both configured, active connection = xero, bare #accounting opens Xero", async () => {
    providersBody = {
      data: PROVIDERS_BOTH.data,
      activeConnection: { provider: "xero", status: "connected" },
    };
    window.history.replaceState({}, "", "/integrations#accounting");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-xero")).toBeTruthy();
    expect(screen.queryByTestId("stub-quickbooks")).toBeNull();
  });

  it("only Xero configured, no connection, bare #accounting opens Xero", async () => {
    providersBody = {
      data: [
        { id: "quickbooks", displayName: "QuickBooks", configured: false, capabilities: ALL_CAPS },
        { id: "xero", displayName: "Xero", configured: true, capabilities: ALL_CAPS },
      ],
      activeConnection: null,
    };
    window.history.replaceState({}, "", "/integrations#accounting");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-xero")).toBeTruthy();
  });

  it("both configured, active xero, explicit #quickbooks wins over the auto-pick", async () => {
    providersBody = {
      data: PROVIDERS_BOTH.data,
      activeConnection: { provider: "xero", status: "connected" },
    };
    window.history.replaceState({}, "", "/integrations#quickbooks");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-quickbooks")).toBeTruthy();
    expect(screen.queryByTestId("stub-xero")).toBeNull();
  });

  it("re-picks the provider when navigating from an explicit hash back to bare #accounting", async () => {
    providersBody = {
      data: PROVIDERS_BOTH.data,
      activeConnection: { provider: "xero", status: "connected" },
    };
    window.history.replaceState({}, "", "/integrations#quickbooks");
    render(<IntegrationsPage />);
    expect(await screen.findByTestId("stub-quickbooks")).toBeTruthy();

    window.location.hash = "accounting";
    // jsdom does not fire hashchange for a scripted hash write.
    fireEvent(window, new HashChangeEvent("hashchange"));

    expect(await screen.findByTestId("stub-xero")).toBeTruthy();
    expect(screen.queryByTestId("stub-quickbooks")).toBeNull();
  });
});

describe("IntegrationsPage header (#7151)", () => {
  beforeEach(() => {
    scope = "partner";
    window.history.replaceState({}, "", "/integrations");
  });

  it("stacks the title and the docs button below md via the shared PageHeader", () => {
    render(<IntegrationsPage />);

    const docsButton = screen.getByTestId("integrations-docs-link");
    const headerRow = docsButton.closest('[class*="flex-col"]');
    expect(headerRow).not.toBeNull();
    expect(headerRow?.className).toContain("md:flex-row");
    // The docs button must be able to wrap/shrink instead of a bare
    // `shrink-0` that runs it off-screen on mobile.
    expect(docsButton.className).not.toContain("shrink-0");
  });
});

describe("IntegrationsPage — scope bar (#9318)", () => {
  beforeEach(() => {
    scope = "partner";
    orgState.currentOrgId = "11111111-1111-4111-8111-111111111111";
    orgState.jwtOrgId = null;
    // The bar sits above org-level integrations; PSA is one.
    window.history.replaceState({}, "", "/integrations#psa");
  });
  afterEach(() => {
    window.history.replaceState({}, "", "/integrations");
  });

  it.each(["#psa", "#psa&connections.q=desk&tickets.page=2"])("opens the PSA tab at %s: its lists keep their state behind the tab", (hash) => {
    window.history.replaceState({}, "", `/integrations${hash}`);
    render(<IntegrationsPage />);
    expect(document.querySelector('a[aria-current="page"]')).toHaveAttribute("href", "#psa");
    // As Back does it, from another tab.
    act(() => { window.history.replaceState({}, "", "/integrations#unifi"); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(document.querySelector('a[aria-current="page"]')).toHaveAttribute("href", "#unifi");
    act(() => { window.history.replaceState({}, "", `/integrations${hash}`); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(document.querySelector('a[aria-current="page"]')).toHaveAttribute("href", "#psa");
  });

  it("names the org being configured and follows the org store", () => {
    const view = render(<IntegrationsPage />);
    expect(screen.getByTestId("integrations-scope-org")).toHaveTextContent("Contoso Ltd");

    orgState.currentOrgId = "22222222-2222-4222-8222-222222222222";
    view.rerender(<IntegrationsPage />);
    expect(screen.getByTestId("integrations-scope-org")).toHaveTextContent("Fabrikam Inc");
  });

  it("offers a Change control that asks the workspace switcher to open", () => {
    const opened = vi.fn();
    window.addEventListener("breeze:open-org-switcher", opened);
    try {
      render(<IntegrationsPage />);
      fireEvent.click(screen.getByTestId("integrations-scope-change"));
      expect(opened).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("breeze:open-org-switcher", opened);
    }
  });

  it("falls back to generic copy when the org is not in the loaded list", () => {
    orgState.currentOrgId = "33333333-3333-4333-8333-333333333333";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("integrations-scope-org")).toHaveTextContent("this organization");
  });

  it("renders no scope bar when no org is resolved", () => {
    orgState.currentOrgId = null;
    render(<IntegrationsPage />);
    expect(screen.queryByTestId("integrations-scope-bar")).not.toBeInTheDocument();
  });

  it("hides Change for an organization-scoped session but still names the org", () => {
    scope = "organization";
    orgState.currentOrgId = null;
    orgState.jwtOrgId = "22222222-2222-4222-8222-222222222222";
    render(<IntegrationsPage />);
    expect(screen.getByTestId("integrations-scope-org")).toHaveTextContent("Fabrikam Inc");
    expect(screen.queryByTestId("integrations-scope-change")).not.toBeInTheDocument();
  });
});

describe("IntegrationsPage — health overview, status badges, scope (critique 10-20)", () => {
  const incident = (over: Record<string, unknown>) => ({
    id: "i1",
    sourceKind: "huntress",
    orgId: null,
    condition: "sync_failed",
    severity: "permanent",
    detail: null,
    displayName: "Huntress",
    fixHref: "/integrations#huntress",
    firstFailedAt: new Date().toISOString(),
    openedAt: new Date().toISOString(),
    lastObservedAt: new Date().toISOString(),
    resolvedAt: null,
    resolution: null,
    ...over,
  });

  beforeEach(() => {
    scope = "partner";
    orgState.currentOrgId = "11111111-1111-4111-8111-111111111111";
    orgState.jwtOrgId = null;
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation((url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            url.includes("/connection-health/incidents?status=open")
              ? {
                  data: [
                    incident({ id: "a" }),
                    incident({
                      id: "b",
                      orgId: "11111111-1111-4111-8111-111111111111",
                      sourceKind: "m365_connection",
                      severity: "transient",
                      displayName: "Microsoft 365",
                      fixHref: "/integrations#m365",
                    }),
                    incident({ id: "c", displayName: "Claude", fixHref: "/settings/connected-apps" }),
                  ],
                  truncated: false,
                }
              : { data: [], truncated: false },
          ),
          { status: 200 },
        ),
      ),
    );
    window.history.replaceState({}, "", "/integrations");
  });
  afterEach(() => {
    window.history.replaceState({}, "", "/integrations");
  });

  it("opens on the connection-health overview, with the notification settings beside it", async () => {
    render(<IntegrationsPage />);
    expect(await screen.findAllByTestId("connection-health-open-row")).toHaveLength(3);
    expect(navLink(/Connection health/)).toHaveAttribute("aria-current", "page");
    expect(screen.queryByTestId("stub-webhooks")).toBeNull();
    // Overview has no single scope: incidents carry their own.
    expect(screen.queryByTestId("integrations-scope-bar")).toBeNull();
    expect(screen.queryByTestId("integrations-scope-partner")).toBeNull();
    expect(screen.getAllByTestId("connection-health-row-scope").map((el) => el.textContent)).toEqual([
      "Partner-wide",
      "Contoso Ltd",
      "Partner-wide",
    ]);
  });

  it("badges each entry with its open problems, colored by the worst severity", async () => {
    render(<IntegrationsPage />);
    const huntress = await screen.findByTestId("integrations-nav-status-huntress");
    expect(huntress).toHaveTextContent("1");
    expect(huntress.className).toContain("text-red-700");
    const m365 = screen.getByTestId("integrations-nav-status-m365");
    expect(m365.className).toContain("text-amber-700");
    // The overview counts every open incident, including fixes off this page.
    expect(screen.getByTestId("integrations-nav-status-overview")).toHaveTextContent("3");
    expect(screen.queryByTestId("integrations-nav-status-psa")).toBeNull();
    // Accessible name carries the count, not a bare number.
    expect(navLink(/Huntress/)).toHaveAccessibleName(/Open problems: 1/);
  });

  describe("after a repair", () => {
    const answer = (list: unknown[]) => new Response(JSON.stringify({ data: list, truncated: false }), { status: 200 });
    let open: () => Promise<Response>;
    let recent: (() => Promise<Response>) | null;
    // A read younger than ten seconds is not repeated for a return.
    const comeBack = async () => {
      await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
    };

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      recent = null;
      open = async () => answer([incident({ id: "a" })]);
      const base = fetchWithAuthMock.getMockImplementation()!;
      fetchWithAuthMock.mockImplementation((url: string, ...rest: unknown[]) =>
        url.includes("/connection-health/incidents?status=open")
          ? open()
          : recent && url.includes("/connection-health/incidents?status=recent") ? recent() : base(url, ...rest),
      );
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const badge = () => screen.queryByTestId("integrations-nav-status-huntress");

    it("drops the old problem from the list and the overview when another entry is opened, without a spinner", async () => {
      render(<IntegrationsPage />);
      await screen.findByTestId("integrations-nav-status-huntress");
      let release: (r: Response) => void = () => undefined;
      open = () => new Promise<Response>((resolve) => { release = resolve; });
      fireEvent.click(navLink(/UniFi/));
      fireEvent.click(navLink(/Connection health/));
      expect(screen.queryByTestId("connection-health-loading")).toBeNull();
      expect(badge()).toBeInTheDocument();
      await act(async () => release(answer([])));
      await waitFor(() => expect(badge()).toBeNull());
      expect(screen.getByTestId("connection-health-empty")).toBeInTheDocument();
    });

    it("reads again when the person comes back to the window, and once a minute while it is open", async () => {
      render(<IntegrationsPage />);
      await screen.findByTestId("integrations-nav-status-huntress");
      open = async () => answer([]);
      await comeBack();
      await waitFor(() => expect(badge()).toBeNull());

      open = async () => answer([incident({ id: "b" })]);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      await waitFor(() => expect(badge()).toBeInTheDocument());
    });

    it("keeps the last list when a later read fails", async () => {
      render(<IntegrationsPage />);
      await screen.findByTestId("integrations-nav-status-huntress");
      const failing = vi.fn(async () => new Response("{}", { status: 500 }));
      open = failing;
      await comeBack();
      expect(failing).toHaveBeenCalledTimes(1);
      expect(badge()).toBeInTheDocument();
      expect(screen.queryByTestId("connection-health-error")).toBeNull();
    });

    it("reads once for one return, and not again within ten seconds", async () => {
      render(<IntegrationsPage />);
      await screen.findByTestId("integrations-nav-status-huntress");
      const reads = vi.fn(async () => answer([]));
      open = reads;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(reads).not.toHaveBeenCalled(); // the page was read a moment ago
      await comeBack(); // visibilitychange and focus
      expect(reads).toHaveBeenCalledTimes(1);
    });

    it("keeps what was recently resolved when only that part of a later read fails", async () => {
      const row = incident({ id: "r", displayName: "Repaired Pax8", resolvedAt: new Date().toISOString(), resolution: "recovered" });
      recent = async () => answer([row]);
      render(<IntegrationsPage />);
      await screen.findByTestId("integrations-nav-status-huntress");
      const toggle = await screen.findByTestId("connection-health-recent-toggle");
      open = async () => answer([]);
      recent = async () => new Response("{}", { status: 500 });
      await comeBack();
      await waitFor(() => expect(badge()).toBeNull());
      expect(toggle).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("connection-health-recent-toggle"));
      expect(screen.getByText("Repaired Pax8")).toBeInTheDocument();
    });

    it("does not let an older answer replace a newer one", async () => {
      render(<IntegrationsPage />);
      await screen.findByTestId("integrations-nav-status-huntress");
      let releaseOld: (r: Response) => void = () => undefined;
      open = () => new Promise<Response>((resolve) => { releaseOld = resolve; });
      await comeBack();
      open = async () => answer([]);
      await comeBack();
      await waitFor(() => expect(badge()).toBeNull());
      await act(async () => releaseOld(answer([incident({ id: "a" })])));
      expect(badge()).toBeNull();
    });

    it("says when a repaired connection leaves the list", async () => {
      render(<IntegrationsPage />);
      expect(await screen.findByTestId("connection-health-next-check")).toHaveTextContent(
        "A repaired connection leaves this list once two checks in a row have found it working. This can take two hours or more.",
      );
    });
  });

  it("carries the same entries and counts in the narrow-screen select", async () => {
    render(<IntegrationsPage />);
    await screen.findByTestId("integrations-nav-status-huntress");
    const select = screen.getByTestId("integrations-nav-select") as HTMLSelectElement;
    expect(within(select).getByRole("option", { name: "Huntress (Open problems: 1)" })).toBeTruthy();
    fireEvent.change(select, { target: { value: "huntress" } });
    expect(window.location.hash).toBe("#huntress");
    expect(screen.getByTestId("stub-huntress")).toBeTruthy();
  });

  it("marks partner-level integrations as partner-wide instead of naming the org", () => {
    window.history.replaceState({}, "", "/integrations#huntress");
    render(<IntegrationsPage />);
    expect(screen.getByTestId("integrations-scope-partner")).toHaveTextContent("Partner-wide");
    expect(screen.queryByTestId("integrations-scope-bar")).toBeNull();
  });

  it("names the org above org-level integrations", () => {
    window.history.replaceState({}, "", "/integrations#m365");
    render(<IntegrationsPage />);
    expect(screen.getByTestId("integrations-scope-org")).toHaveTextContent("Contoso Ltd");
    expect(screen.queryByTestId("integrations-scope-partner")).toBeNull();
  });

  it("starts an organization-scoped session on its first integration, not the partner-only overview", () => {
    scope = "organization";
    render(<IntegrationsPage />);
    expect(queryNavLink(/Connection health/)).toBeNull();
    expect(screen.getByTestId("stub-psa")).toBeTruthy();
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith("/connection-health/incidents?status=open");
  });

  it("renders a single h1 for the page", () => {
    render(<IntegrationsPage />);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });
});
