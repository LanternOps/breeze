import "@/lib/i18n";
import type { ReactElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The organization on an integration card opens the organization, for a person who may open it. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
const claims = vi.hoisted(() => ({ scope: "partner", orgId: null as string | null, partnerId: "p-1" as string | null }));
vi.mock("@/lib/authScope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authScope")>()),
  useJwtClaims: () => ({ status: "resolved", claims }),
  getJwtClaims: () => claims,
}));
const orgState = vi.hoisted(() => ({
  currentOrgId: "org-1" as string | null, allOrgs: false, error: null, organizationsLoaded: true,
  organizations: [{ id: "org-1", name: "Acme" }], fetchOrganizations: async () => {},
}));
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(orgState) : orgState), { getState: () => orgState, subscribe: () => () => {} }),
}));

import { useAuthStore } from "../../stores/auth";
import ConnectionHealthPanel from "./ConnectionHealthPanel";
import IntegrationsPage from "./IntegrationsPage";
import M365ActionsStaleManifestTable from "./M365ActionsStaleManifestTable";
import M365Integration from "./M365Integration";
import { M365ConfirmTenantPanel } from "./M365ConfirmTenantPanel";
import M365TenantSection from "./M365TenantSection";

const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { id: "u-1", canManagePartnerWide: true, permissions: grants.map((g) => ({ resource: g.split(":")[0], action: g.split(":")[1] })) } as never,
});

let answers: Array<[part: string, body: unknown]>;
beforeEach(() => {
  window.history.replaceState({}, "", "/integrations");
  answers = [];
  claims.scope = "partner";
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(answers.find(([part]) => url.includes(part))?.[1] ?? { data: [] }), { status: 200 }));
});

async function opens(testId: string, page: ReactElement, prepare?: () => Promise<void>, orgId = "org-1") {
  signIn("*:*");
  render(page);
  await prepare?.();
  const link = await within(await screen.findByTestId(testId)).findByRole("link", { name: "Acme" });
  expect(link.getAttribute("href")).toBe(`/organizations/${orgId}`);

  cleanup();
  signIn("webhooks:read", "organizations:write");
  render(page);
  await prepare?.();
  const text = await screen.findByTestId(testId);
  await waitFor(() => expect(text.textContent).toContain("Acme"));
  expect(within(text).queryByRole("link", { name: "Acme" })).toBeNull();
}

describe("the organization on an integration card", () => {
  const incident = {
    id: "i1", sourceKind: "psa", orgId: "org-1", condition: "sync_failed", severity: "permanent", detail: null, displayName: "ConnectWise", fixHref: null,
    firstFailedAt: "2026-09-01T00:00:00Z", openedAt: "2026-09-01T00:00:00Z", lastObservedAt: "2026-09-01T00:00:00Z", resolvedAt: null, resolution: null,
  };
  const health = (open: unknown[], recent: unknown[]) => { answers = [["status=open", { data: open, truncated: false }], ["status=", { data: recent, truncated: false }]]; };
  const name = () => "Acme";

  it("has old Microsoft 365 permissions", async () => {
    answers = [["stale-manifest", { currentManifestVersion: 3, connections: [{
      id: "44444444-4444-4444-8444-444444444444", orgId: "11111111-1111-4111-8111-111111111111", orgName: "Acme", displayName: "Tenant",
      tenantId: null, manifestVersion: 2, currentManifestVersion: 3, status: "active", lastVerifiedAt: null,
    }] }]];
    await opens("m365-stale-connection-row", <M365ActionsStaleManifestTable />, undefined, "11111111-1111-4111-8111-111111111111");

    // Enter on the name opens the organization; the row's own action (to switch to it) stays out of it.
    cleanup();
    signIn("*:*");
    render(<M365ActionsStaleManifestTable />);
    expect(fireEvent.keyDown(await screen.findByRole("link", { name: "Acme" }), { key: "Enter" })).toBe(true);
  });

  it("has a connection with a problem", async () => {
    health([incident], []);
    await opens("connection-health-open-row", <ConnectionHealthPanel resolveOrgName={name} />);
  });

  it("had a connection with a problem that is over", async () => {
    health([], [{ ...incident, resolvedAt: "2026-09-02T00:00:00Z", resolution: "recovered" }]);
    await opens("connection-health-recent-row", <ConnectionHealthPanel resolveOrgName={name} />, async () => {
      fireEvent.click(await screen.findByTestId("connection-health-recent-toggle"));
    });
  });

  it("is the one that the page is set up for", async () => {
    window.history.replaceState({}, "", "/integrations#webhooks");
    await opens("integrations-scope-bar", <IntegrationsPage />);
  });

  it("has a Microsoft 365 tenant", async () => {
    await opens("m365-tenant-identity", <M365TenantSection />);
  });

  it("gets access to the tenant that is confirmed", async () => {
    answers = [["/pending", { tenantId: "11111111-1111-4111-8111-111111111111", administratorUsername: null, expiresAt: "2030-01-01T00:00:00Z" }]];
    await opens("confirm", <M365ConfirmTenantPanel apiBase="/m365/customer-graph-read" orgId="org-1" canWrite onCancelled={() => {}} testId="confirm" />);
    expect(screen.getByTestId("confirm").textContent).toContain("Breeze will request access to THIS tenant for Acme.");
  });

  it("has an older Microsoft 365 connection", async () => {
    answers = [["/m365", { connection: null, connected: false }]];
    await opens("legacy", <div data-testid="legacy"><M365Integration /></div>);
  });
});
