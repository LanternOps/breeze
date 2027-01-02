import { act, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n, loadLocale } from "@/lib/i18n";

const fetchWithAuth = vi.fn();
const showToast = vi.fn();
const navigateTo = vi.fn();

vi.mock("../../stores/auth", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
  resolveApiOrigin: vi.fn(() => "https://us.2breeze.app"),
}));
// Token-capability gate: the partner config UI renders based on JWT claims,
// never on the org selected in the header.
const getJwtClaims = vi.fn(
  (): { scope: string | null; orgId: string | null; partnerId: string | null } => ({
    scope: "organization",
    orgId: null,
    partnerId: null,
  }),
);
vi.mock("../../lib/authScope", () => ({
  getJwtClaims: () => getJwtClaims(),
  useJwtClaims: () => ({ status: "resolved", claims: getJwtClaims() }),
  loginPathWithNext: () => "/login",
}));
// Each row is also drawn as a card for a phone: mappingCards.test.tsx.
vi.mock("../shared/ResponsiveTable", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/ResponsiveTable")>()),
  ResponsiveTable: ({ table }: { table: React.ReactNode }) => table,
}));
vi.mock("../shared/Toast", () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));
vi.mock("@/lib/navigation", () => ({
  navigateTo: (...args: unknown[]) => navigateTo(...args),
}));

import { formatDateTime } from "@/lib/dateTimeFormat";
import SecurityIntegration from "./SecurityIntegration";
import { useOrgStore } from "../../stores/orgStore";
import { expectReady, expectWaiting, held } from "../../testUtils/waitingButton";

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const existingIntegration = {
  id: "s1-1",
  partnerId: "partner-1",
  name: "Production S1",
  managementUrl: "https://acme.sentinelone.net",
  isActive: true,
  lastSyncAt: "2026-06-18T12:00:00.000Z",
  lastSyncStatus: "success",
  lastSyncError: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const breezeOrg = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Acme Corp",
};

const summary = {
  totalAgents: 10,
  mappedDevices: 8,
  infectedAgents: 0,
  activeThreats: 0,
  highOrCriticalThreats: 0,
  pendingActions: 0,
  reportedThreatCount: 0,
};

const discoveredSite = {
  s1SiteId: "s1-site-1",
  s1SiteName: "Acme Site",
  agentsCount: 5,
  mappedOrgId: null,
  mappedOrgName: null,
  provisional: false,
};

/** Mock the partner-scope load fan-out: integration + status + sites + orgs. */
function mockPartnerLoad(
  options: {
    integration?: typeof existingIntegration | null;
    sites?: unknown[];
  } = {},
) {
  const integration =
    options.integration === undefined ? null : options.integration;
  const sites = options.sites ?? [];
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/s1/integration" && init?.method === "POST") {
      return jsonResponse(
        { data: { ...existingIntegration } },
        integration ? 200 : 201,
      );
    }
    if (url === "/s1/organizations/map" && init?.method === "POST") {
      return jsonResponse({
        data: {
          ...discoveredSite,
          mappedOrgId: breezeOrg.id,
          mappedOrgName: breezeOrg.name,
        },
      });
    }
    if (url === "/s1/integration" && init?.method === "DELETE")
      return jsonResponse({ success: true, data: { id: "s1-1", isActive: false } });
    if (url === "/s1/sync" && init?.method === "POST")
      return jsonResponse({ queued: true });
    if (url === "/s1/integration") return jsonResponse({ data: integration });
    if (url === "/s1/status") return jsonResponse({ summary, mapped: true });
    if (url === "/s1/sites")
      return jsonResponse({
        data: sites,
        integrationId: integration?.id ?? null,
      });
    if (url.startsWith("/orgs/organizations"))
      return jsonResponse({ data: [breezeOrg] });
    return jsonResponse({}, 404);
  });
}

/** Partner-scope token: can manage the partner connection regardless of org. */
function asPartnerAdmin() {
  getJwtClaims.mockReturnValue({
    scope: "partner",
    orgId: null,
    partnerId: "partner-1",
  });
}

/** Org-scope token: read-only per-org status views only. */
function asOrgUser() {
  getJwtClaims.mockReturnValue({
    scope: "organization",
    orgId: breezeOrg.id,
    partnerId: "partner-1",
  });
}

describe("SecurityIntegration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    asOrgUser();
    useOrgStore.setState({ currentOrgId: breezeOrg.id });
  });

  it("renders the credential form and a mapping row for a partner admin even with an org selected", async () => {
    asPartnerAdmin();
    // An org IS selected in the header — the config UI must still render.
    useOrgStore.setState({ currentOrgId: breezeOrg.id });
    mockPartnerLoad({
      integration: existingIntegration,
      sites: [discoveredSite],
    });

    render(<SecurityIntegration />);

    await waitFor(() =>
      expect(screen.getByText("Partner connection")).toBeInTheDocument(),
    );
    // Credential form
    expect(screen.getByTestId("s1-name")).toBeInTheDocument();
    expect(screen.getByTestId("s1-management-url")).toBeInTheDocument();
    expect(screen.getByTestId("s1-api-token")).toBeInTheDocument();
    // Mapping table + discovered site row
    expect(screen.getByText("Site mapping")).toBeInTheDocument();
    expect(screen.getByText("Acme Site")).toBeInTheDocument();
    expect(screen.getByTestId("s1-site-s1-site-1")).toBeInTheDocument();
    // No "switch scope" prompts for a partner admin.
    expect(
      screen.queryByTestId("s1-org-not-connected"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("s1-org-unmapped")).not.toBeInTheDocument();

    expect(fetchWithAuth).toHaveBeenCalledWith("/s1/integration");
    expect(fetchWithAuth).toHaveBeenCalledWith("/s1/sites");
    expect(fetchWithAuth).toHaveBeenCalledWith("/orgs/organizations?page=1&limit=100", undefined);
  });

  it("renders the config UI for a partner admin during the transient pre-hydration null org", async () => {
    asPartnerAdmin();
    useOrgStore.setState({ currentOrgId: null });
    mockPartnerLoad({
      integration: existingIntegration,
      sites: [discoveredSite],
    });

    render(<SecurityIntegration />);

    await waitFor(() =>
      expect(screen.getByText("Partner connection")).toBeInTheDocument(),
    );
    expect(screen.getByText("Site mapping")).toBeInTheDocument();
  });

  it('shows a "pending sync" hint for provisional sites', async () => {
    asPartnerAdmin();
    mockPartnerLoad({
      integration: existingIntegration,
      sites: [
        {
          ...discoveredSite,
          s1SiteId: "name:Legacy",
          s1SiteName: "Legacy",
          provisional: true,
        },
      ],
    });

    render(<SecurityIntegration />);
    await waitFor(() =>
      expect(screen.getByText("Site mapping")).toBeInTheDocument(),
    );
    expect(screen.getByText(/pending sync/i)).toBeInTheDocument();
  });

  it("maps a discovered site to a Breeze org and posts the right body", async () => {
    asPartnerAdmin();
    mockPartnerLoad({
      integration: existingIntegration,
      sites: [discoveredSite],
    });

    render(<SecurityIntegration />);
    await waitFor(() =>
      expect(screen.getByText("Site mapping")).toBeInTheDocument(),
    );

    fireEvent.change(screen.getByTestId("s1-site-map-s1-site-1"), {
      target: { value: breezeOrg.id },
    });
    fireEvent.click(screen.getByTestId("s1-site-map-s1-site-1-save"));

    await waitFor(() => {
      expect(
        fetchWithAuth.mock.calls.some(
          ([url, init]) =>
            url === "/s1/organizations/map" && init?.method === "POST",
        ),
      ).toBe(true);
    });
    const mapCall = fetchWithAuth.mock.calls.find(
      ([url, init]) =>
        url === "/s1/organizations/map" && init?.method === "POST",
    );
    expect(JSON.parse(String(mapCall?.[1]?.body))).toMatchObject({
      integrationId: "s1-1",
      s1SiteId: "s1-site-1",
      orgId: breezeOrg.id,
    });
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
  });

  it("renders read-only status in org view when the org is mapped", async () => {
    // org scope (currentOrgId set in beforeEach)
    fetchWithAuth.mockImplementation(async (url: string) => {
      // Real route: mapped org → full integration object, no `mapped`/`connected` flags.
      if (url === "/s1/integration")
        return jsonResponse({ data: existingIntegration });
      if (url === "/s1/status") return jsonResponse({ summary, mapped: true });
      return jsonResponse({}, 404);
    });

    render(<SecurityIntegration />);

    await waitFor(() =>
      expect(screen.getByTestId("s1-sync-status")).toBeInTheDocument(),
    );
    // No credential form / mapping table in org scope.
    expect(screen.queryByText("Partner connection")).not.toBeInTheDocument();
    expect(screen.queryByTestId("s1-name")).not.toBeInTheDocument();
    expect(screen.queryByText("Site mapping")).not.toBeInTheDocument();
    // Coverage is shown read-only.
    expect(screen.getByTestId("s1-coverage")).toBeInTheDocument();
    // Partner-only endpoints are not called in org scope.
    expect(fetchWithAuth).not.toHaveBeenCalledWith("/s1/sites");
    expect(fetchWithAuth).not.toHaveBeenCalledWith(expect.stringContaining("/orgs/organizations"), expect.anything());
  });

  it("never renders the config UI for an org-scope token, even with no org selected", async () => {
    // A null currentOrgId (e.g. transient pre-hydration state) must not be
    // mistaken for partner capability — the token is org-scoped.
    useOrgStore.setState({ currentOrgId: null });
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === "/s1/integration")
        return jsonResponse({ data: existingIntegration });
      if (url === "/s1/status") return jsonResponse({ summary, mapped: true });
      return jsonResponse({}, 404);
    });

    render(<SecurityIntegration />);

    await waitFor(() =>
      expect(screen.getByTestId("s1-sync-status")).toBeInTheDocument(),
    );
    expect(screen.queryByText("Partner connection")).not.toBeInTheDocument();
    expect(screen.queryByTestId("s1-name")).not.toBeInTheDocument();
    expect(screen.queryByText("Site mapping")).not.toBeInTheDocument();
    expect(fetchWithAuth).not.toHaveBeenCalledWith("/s1/sites");
    expect(fetchWithAuth).not.toHaveBeenCalledWith(expect.stringContaining("/orgs/organizations"), expect.anything());
  });

  it('renders the amber "not mapped" notice in org view when unmapped (not a switch-scope prompt)', async () => {
    // Real route: org connected to a partner integration but THIS org isn't
    // mapped → `{ data: null, mapped: false, connected: true }`. `data` is null
    // (no managementUrl/token leak) but `connected` distinguishes it from
    // "partner not connected" (`{ data: null }`).
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === "/s1/integration")
        return jsonResponse({ data: null, mapped: false, connected: true });
      if (url === "/s1/status")
        return jsonResponse({ summary: null, mapped: false });
      return jsonResponse({}, 404);
    });

    render(<SecurityIntegration />);

    await waitFor(() =>
      expect(screen.getByTestId("s1-org-unmapped")).toBeInTheDocument(),
    );
    expect(
      screen.getByText(/isn't mapped to a SentinelOne site yet/i),
    ).toBeInTheDocument();
    // Not the "switch scope to connect" prompt — the partner IS connected.
    expect(
      screen.queryByTestId("s1-org-not-connected"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Partner connection")).not.toBeInTheDocument();
    expect(screen.queryByTestId("s1-name")).not.toBeInTheDocument();
  });

  it('renders the "not connected yet" prompt in org view when the partner has no integration', async () => {
    // Real route "no integration": `{ data: null }` with no `connected` flag.
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === "/s1/integration") return jsonResponse({ data: null });
      if (url === "/s1/status") {
        return jsonResponse({
          summary: {
            totalAgents: 0,
            mappedDevices: 0,
            infectedAgents: 0,
            activeThreats: 0,
            highOrCriticalThreats: 0,
            pendingActions: 0,
            reportedThreatCount: 0,
          },
        });
      }
      return jsonResponse({}, 404);
    });

    render(<SecurityIntegration />);

    await waitFor(() =>
      expect(screen.getByTestId("s1-org-not-connected")).toBeInTheDocument(),
    );
    // Not the amber "unmapped" notice — the partner has no integration at all.
    expect(screen.queryByTestId("s1-org-unmapped")).not.toBeInTheDocument();
    expect(screen.queryByText("Partner connection")).not.toBeInTheDocument();
  });

  it("counts coverage for all organizations on the partner tab, whatever the header selects, and says so", async () => {
    asPartnerAdmin();
    mockPartnerLoad({ integration: existingIntegration });
    render(<SecurityIntegration />);

    expect(await screen.findByTestId("s1-coverage-scope")).toHaveTextContent("Numbers for all organizations");
    expect(fetchWithAuth).toHaveBeenCalledWith("/s1/status", { orgIdOverride: null });
    // The answer counts threats of any status.
    expect(screen.getByTestId("s1-coverage")).toHaveTextContent("High/critical threats, including resolved");
  });

  it("keeps the numbers of all organizations when the answer for one organization arrives late", async () => {
    asOrgUser(); // the token is not known yet
    mockPartnerLoad({ integration: existingIntegration });
    const base = fetchWithAuth.getMockImplementation()!;
    let releaseOne: (r: Response) => void = () => undefined;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit & { orgIdOverride?: null }) => {
      if (url !== "/s1/status") return base(url, init);
      if (init?.orgIdOverride === null) return jsonResponse({ summary: { ...summary, totalAgents: 4321 }, mapped: true });
      return new Promise<Response>((resolve) => { releaseOne = resolve; });
    });
    const { rerender } = render(<SecurityIntegration />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith("/s1/status"));
    asPartnerAdmin();
    rerender(<SecurityIntegration />);
    await waitFor(() => expect(screen.getByTestId("s1-coverage")).toHaveTextContent("4321"));

    await act(async () => releaseOne(jsonResponse({ summary: { ...summary, totalAgents: 17 }, mapped: true })));
    expect(screen.getByTestId("s1-coverage")).toHaveTextContent("4321");
  });

  it("does not promise all organizations to an organization user", async () => {
    asOrgUser();
    mockPartnerLoad({ integration: existingIntegration });
    render(<SecurityIntegration />);

    await screen.findByTestId("s1-coverage");
    expect(screen.queryByTestId("s1-coverage-scope")).toBeNull();
    expect(fetchWithAuth).toHaveBeenCalledWith("/s1/status");
  });

  describe("sync now", () => {
    let server: Partial<Omit<typeof existingIntegration, "lastSyncError">> & { lastSyncError?: string | null };

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      asPartnerAdmin();
      mockPartnerLoad({ integration: existingIntegration });
      server = {};
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
        url === "/s1/integration" && !init?.method
          ? jsonResponse({ data: { ...existingIntegration, ...server } })
          : base(url, init),
      );
    });
    afterEach(() => {
      vi.useRealTimers();
      // Whatever a sync has to say stands beside its button, and only there.
      expect(showToast).not.toHaveBeenCalled();
    });

    const startSync = async () => {
      render(<SecurityIntegration />);
      await screen.findByTestId("s1-name");
      fireEvent.change(screen.getByTestId("s1-name"), { target: { value: "Typed name" } });
      fireEvent.change(screen.getByTestId("s1-api-token"), { target: { value: "typed-token" } });
      fireEvent.click(screen.getByTestId("s1-sync"));
      await waitFor(() => expect(screen.getByTestId("s1-sync-message")).toHaveTextContent("Sync triggered"));
    };
    const syncEnds = async (next: typeof server) => {
      server = next;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
    };

    const wait = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    const ended = (iso: string) => `A SentinelOne sync ended at ${formatDateTime(iso)}`;

    it("keeps the panel and the typed fields, and says when a sync ended, not that the requested one did", async () => {
      await startSync();
      await syncEnds({});
      expect(screen.queryByTestId("s1-loading")).toBeNull();
      expect(screen.getByTestId("s1-sync")).toHaveAttribute("aria-disabled", "true");

      await syncEnds({ lastSyncAt: "2026-06-19T12:00:00.000Z" });
      expect(await screen.findByTestId("s1-sync-message")).toHaveTextContent(ended("2026-06-19T12:00:00.000Z"));
      expect(screen.getByTestId("s1-sync-message")).not.toHaveTextContent("finished");
      expect(screen.queryByTestId("s1-loading")).toBeNull();
      expect(screen.getByTestId("s1-name")).toHaveValue("Typed name");
      expect(screen.getByTestId("s1-api-token")).toHaveValue("typed-token");
      expectReady(screen.getByTestId("s1-sync"));
    });

    it("says that a failed try is tried again, and calls the sync failed only when the wait is over", async () => {
      await startSync();
      await syncEnds({ lastSyncStatus: "error", lastSyncError: "Token expired", updatedAt: "2026-06-19T12:00:00.000Z" });
      await wait(60_000);
      expect(screen.getByTestId("s1-sync-message")).toHaveTextContent("The last try failed: Token expired. Breeze tries again.");
      expect(screen.getByTestId("s1-sync")).toHaveAttribute("aria-disabled", "true");

      await wait(60_000);
      expect(await screen.findByTestId("s1-sync-message")).toHaveTextContent("SentinelOne sync failed: Token expired");
      expectReady(screen.getByTestId("s1-sync"));
    });

    it("does not call a sync failed whose second try runs for 20 seconds and succeeds", async () => {
      await startSync();
      await syncEnds({ lastSyncStatus: "error", lastSyncError: "Upstream busy", updatedAt: "2026-06-19T12:00:00.000Z" });
      await wait(20_000);
      await syncEnds({ lastSyncAt: "2026-06-19T12:00:25.000Z" });
      expect(await screen.findByTestId("s1-sync-message")).toHaveTextContent(ended("2026-06-19T12:00:25.000Z"));
    });

    it("does not report an old failure as the new one when the connection is saved meanwhile", async () => {
      const old = { lastSyncStatus: "error", lastSyncError: "Token expired" };
      server = old;
      const saved = { ...existingIntegration, ...old, updatedAt: "2026-06-19T12:00:00.000Z" };
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === "/s1/integration" && init?.method === "POST") {
          server = saved; // a save moves updatedAt and leaves the old error
          return jsonResponse({ data: saved });
        }
        return base(url, init);
      });
      await startSync();
      fireEvent.click(screen.getByTestId("s1-save"));
      await screen.findByTestId("s1-save-message");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByTestId("s1-sync-message")).not.toHaveTextContent("failed");
      await syncEnds({ lastSyncAt: "2026-06-19T12:01:00.000Z" });
      expect(await screen.findByTestId("s1-sync-message")).toHaveTextContent(ended("2026-06-19T12:01:00.000Z"));
    });

    it("says that a sync was only partly read", async () => {
      await startSync();
      await syncEnds({ lastSyncAt: "2026-06-19T12:00:00.000Z", lastSyncStatus: "partial", lastSyncError: "Results were truncated" });
      expect(await screen.findByTestId("s1-sync-message")).toHaveTextContent(
        `${ended("2026-06-19T12:00:00.000Z")}, with gaps: Results were truncated`,
      );
    });

    it.each([["answers", false], ["fails", true]])(
      "does not take a sync that ended before the click for the new one when the read before the click %s",
      async (_label, fails) => {
        render(<SecurityIntegration />);
        await screen.findByTestId("s1-name");
        server = { lastSyncAt: "2026-06-18T18:00:00.000Z" }; // a scheduled sync, since the page was opened
        if (fails) fetchWithAuth.mockImplementationOnce(async () => jsonResponse({ error: "busy" }, 503));
        fireEvent.click(screen.getByTestId("s1-sync"));
        await waitFor(() => expect(screen.getByTestId("s1-sync-message")).toHaveTextContent("Sync triggered"));
        await wait(6100);
        expect(screen.getByTestId("s1-sync-message")).toHaveTextContent("Sync triggered");

        await syncEnds({ lastSyncAt: "2026-06-19T12:00:00.000Z" });
        expect(await screen.findByTestId("s1-sync-message")).toHaveTextContent(ended("2026-06-19T12:00:00.000Z"));
      },
    );

    it("says a refused request once, beside its button", async () => {
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
        url === "/s1/sync" ? jsonResponse({ error: "Too many syncs" }, 429) : base(url, init));
      render(<SecurityIntegration />);
      fireEvent.click(await screen.findByTestId("s1-sync"));
      await waitFor(() => expect(screen.getByTestId("s1-sync-message")).toHaveTextContent("Too many syncs"));
      expectReady(screen.getByTestId("s1-sync"));
    });

    it("stops and says so when somebody else disconnected SentinelOne", async () => {
      await startSync();
      mockPartnerLoad({ integration: null });
      await wait(3100);
      expect(await screen.findByTestId("s1-sync-message")).toHaveTextContent("SentinelOne is not connected any more.");
      expect(screen.queryByTestId("s1-sync")).toBeNull();
      const reads = fetchWithAuth.mock.calls.length;
      await wait(9000);
      expect(fetchWithAuth.mock.calls).toHaveLength(reads);
    });
  });

  it("keeps typed fields when the header changes the organization", async () => {
    asPartnerAdmin();
    mockPartnerLoad({ integration: existingIntegration });
    render(<SecurityIntegration />);
    fireEvent.change(await screen.findByTestId("s1-name"), { target: { value: "Typed name" } });
    await act(async () => {
      useOrgStore.setState({ currentOrgId: "00000000-0000-4000-8000-000000000099" });
    });
    expect(screen.getByTestId("s1-name")).toHaveValue("Typed name");
  });

  it("saves credentials via runAction with the right body", async () => {
    asPartnerAdmin();
    mockPartnerLoad({ integration: null });

    render(<SecurityIntegration />);
    await screen.findByTestId("s1-panel");
    await waitFor(() =>
      expect(screen.getByText("Partner connection")).toBeInTheDocument(),
    );

    fireEvent.change(screen.getByTestId("s1-name"), {
      target: { value: "My Tenant" },
    });
    fireEvent.change(screen.getByTestId("s1-management-url"), {
      target: { value: "https://t.sentinelone.net" },
    });
    fireEvent.change(screen.getByTestId("s1-api-token"), {
      target: { value: "tok-123" },
    });
    fireEvent.click(screen.getByTestId("s1-save"));

    await waitFor(() => {
      expect(
        fetchWithAuth.mock.calls.some(
          ([url, init]) => url === "/s1/integration" && init?.method === "POST",
        ),
      ).toBe(true);
    });
    const postCall = fetchWithAuth.mock.calls.find(
      ([url, init]) => url === "/s1/integration" && init?.method === "POST",
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toMatchObject({
      name: "My Tenant",
      managementUrl: "https://t.sentinelone.net",
      apiToken: "tok-123",
      isActive: true,
    });
    await waitFor(() => expect(screen.getByTestId("s1-save-message")).toHaveTextContent("Integration saved"));
    expect(showToast).not.toHaveBeenCalled();
  });

  it("says a warning of the save in place of the plain result", async () => {
    asPartnerAdmin();
    mockPartnerLoad({ integration: existingIntegration });
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      url === "/s1/integration" && init?.method === "POST" ? jsonResponse({ data: existingIntegration, warning: "Saved, but no sync could be queued" }) : base(url, init));
    render(<SecurityIntegration />);
    fireEvent.click(await screen.findByTestId("s1-save"));
    await waitFor(() => expect(screen.getByTestId("s1-save-message")).toHaveTextContent("Saved, but no sync could be queued"));
    expect(screen.getByTestId("s1-save-message")).toHaveClass("text-warning-ink");
    expect(showToast).not.toHaveBeenCalled();
  });

  it("still says that it was saved when the read after the first save fails", async () => {
    asPartnerAdmin();
    mockPartnerLoad({ integration: null });
    const base = fetchWithAuth.getMockImplementation()!;
    let saved = false;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/s1/integration" && init?.method === "POST") saved = true;
      else if (url === "/s1/integration" && saved) return jsonResponse({ error: "busy" }, 503);
      return base(url, init);
    });
    render(<SecurityIntegration />);
    fireEvent.change(await screen.findByTestId("s1-name"), { target: { value: "My Tenant" } });
    fireEvent.change(screen.getByTestId("s1-management-url"), { target: { value: "https://console.example.com" } });
    fireEvent.change(screen.getByTestId("s1-api-token"), { target: { value: "tok-123" } });
    fireEvent.click(screen.getByTestId("s1-save"));
    await screen.findByTestId("s1-load-error");
    expect(screen.getByTestId("s1-save-message")).toHaveTextContent("Integration saved");
  });

  it.each([
    ["s1-save", "/s1/integration", 200, { warning: "Saved, but no sync could be queued" }, "warning", "Saved, but no sync could be queued"],
    ["s1-save", "/s1/integration", 200, {}, "success", "Integration saved"],
    ["s1-save", "/s1/integration", 500, { error: "Not saved" }, "error", "Not saved"],
    ["s1-sync", "/s1/sync", 200, {}, "success", "Sync triggered"],
    ["s1-sync", "/s1/sync", 429, { error: "Too many syncs" }, "error", "Too many syncs"],
  ])("says the answer to %s (%s, %i) as a toast when the person has left the panel", async (button, path, status, body, type, message) => {
    asPartnerAdmin();
    mockPartnerLoad({ integration: existingIntegration });
    const waiting = held<Response>();
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      url === path && init?.method === "POST" ? waiting.promise : base(url, init));
    const { unmount } = render(<SecurityIntegration />);
    fireEvent.click(await screen.findByTestId(button));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(path, expect.objectContaining({ method: "POST" })));
    unmount();
    await act(async () => waiting.answer(jsonResponse(body, status)));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type, message })));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it("says a failed save once, beside the form", async () => {
    asPartnerAdmin();
    fetchWithAuth.mockImplementation(
      async (url: string, init?: RequestInit) => {
        if (url === "/s1/integration" && init?.method === "POST") {
          return jsonResponse(
            { error: "Invalid SentinelOne credentials" },
            400,
          );
        }
        if (url === "/s1/integration") return jsonResponse({ data: null });
        if (url === "/s1/status") return jsonResponse({ summary: null });
        if (url === "/s1/sites") return jsonResponse({ data: [] });
        if (url.startsWith("/orgs/organizations"))
          return jsonResponse({ data: [breezeOrg] });
        return jsonResponse({}, 404);
      },
    );

    render(<SecurityIntegration />);
    await waitFor(() =>
      expect(screen.getByText("Partner connection")).toBeInTheDocument(),
    );

    fireEvent.change(screen.getByTestId("s1-name"), {
      target: { value: "My Tenant" },
    });
    fireEvent.change(screen.getByTestId("s1-management-url"), {
      target: { value: "https://t.sentinelone.net" },
    });
    fireEvent.change(screen.getByTestId("s1-api-token"), {
      target: { value: "bad-token" },
    });
    fireEvent.click(screen.getByTestId("s1-save"));

    await waitFor(() =>
      expect(screen.getByTestId("s1-save-message")).toHaveTextContent(
        "Invalid SentinelOne credentials",
      ),
    );
    expect(showToast).not.toHaveBeenCalled();
  });
  describe("disconnect", () => {
    const deleteCalls = () =>
      fetchWithAuth.mock.calls.filter(
        ([url, init]) => url === "/s1/integration" && init?.method === "DELETE",
      );

    it("shows the Disconnect button only for a connected partner admin", async () => {
      asPartnerAdmin();
      mockPartnerLoad({ integration: null });
      const { unmount } = render(<SecurityIntegration />);
      await screen.findByTestId("s1-save");
      expect(screen.queryByTestId("s1-disconnect")).not.toBeInTheDocument();
      unmount();

      mockPartnerLoad({ integration: existingIntegration });
      render(<SecurityIntegration />);
      expect(await screen.findByTestId("s1-disconnect")).toBeInTheDocument();
    });

    it("hides Disconnect for an org-scope token", async () => {
      asOrgUser();
      mockPartnerLoad({ integration: existingIntegration });
      render(<SecurityIntegration />);
      await screen.findByTestId("s1-panel");
      expect(screen.queryByTestId("s1-disconnect")).not.toBeInTheDocument();
    });

    it("explains what stops and what is kept, and sends nothing on cancel", async () => {
      asPartnerAdmin();
      mockPartnerLoad({ integration: existingIntegration });
      render(<SecurityIntegration />);
      fireEvent.click(await screen.findByTestId("s1-disconnect"));

      expect(await screen.findByText("Disconnect SentinelOne?")).toBeInTheDocument();
      expect(screen.getByText(/Syncing stops/)).toBeInTheDocument();
      expect(screen.getByText(/already synced are kept/)).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByText("Disconnect SentinelOne?")).not.toBeInTheDocument(),
      );
      expect(deleteCalls()).toHaveLength(0);
    });

    it("sends DELETE /s1/integration on confirm, toasts and reloads", async () => {
      asPartnerAdmin();
      mockPartnerLoad({ integration: existingIntegration });
      render(<SecurityIntegration />);
      fireEvent.click(await screen.findByTestId("s1-disconnect"));
      const loadsBefore = fetchWithAuth.mock.calls.filter(
        ([url, init]) => url === "/s1/integration" && !init,
      ).length;

      fireEvent.click(await screen.findByTestId("s1-disconnect-confirm"));

      await waitFor(() => expect(deleteCalls()).toHaveLength(1));
      await waitFor(() =>
        expect(showToast).toHaveBeenCalledWith(
          expect.objectContaining({ type: "success", message: "SentinelOne disconnected" }),
        ),
      );
      await waitFor(() =>
        expect(
          fetchWithAuth.mock.calls.filter(
            ([url, init]) => url === "/s1/integration" && !init,
          ).length,
        ).toBeGreaterThan(loadsBefore),
      );
      await waitFor(() =>
        expect(screen.queryByText("Disconnect SentinelOne?")).not.toBeInTheDocument(),
      );
    });

    it("toasts the API error when disconnect fails", async () => {
      asPartnerAdmin();
      mockPartnerLoad({ integration: existingIntegration });
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === "/s1/integration" && init?.method === "DELETE")
          return jsonResponse({ error: "No SentinelOne integration connected" }, 404);
        return base(url, init);
      });
      render(<SecurityIntegration />);
      fireEvent.click(await screen.findByTestId("s1-disconnect"));
      fireEvent.click(await screen.findByTestId("s1-disconnect-confirm"));
      await waitFor(() =>
        expect(showToast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "error",
            message: "No SentinelOne integration connected",
          }),
        ),
      );
    });
  });

  describe("sorting and pages of the site mapping", () => {
    const shown = () => screen.getAllByTestId(/^s1-site-s/).map((row) => row.getAttribute("data-testid")!.replace("s1-site-", ""));
    const site = (id: string, over: Record<string, unknown> = {}) => ({ ...discoveredSite, s1SiteId: id, s1SiteName: id, ...over });

    it("sorts by every column that has an order; sites without an organization stand last", async () => {
      asPartnerAdmin();
      mockPartnerLoad({ integration: existingIntegration, sites: [
        site("s-b", { s1SiteName: "Bravo", agentsCount: 10, mappedOrgId: "o-1", mappedOrgName: "Zulu" }),
        site("s-a", { s1SiteName: "Alpha", agentsCount: 9 }),
        site("s-c", { s1SiteName: "Charlie", agentsCount: 1, mappedOrgId: "o-2", mappedOrgName: "Acme" }),
      ] });
      render(<SecurityIntegration />);
      fireEvent.click(await screen.findByRole("button", { name: "Sort by S1 site" }));
      expect(shown()).toEqual(["s-a", "s-b", "s-c"]);
      fireEvent.click(screen.getByTestId("s1-sites-sort-agents"));
      expect(shown()).toEqual(["s-c", "s-a", "s-b"]);
      fireEvent.click(screen.getByTestId("s1-sites-sort-org"));
      expect(shown()).toEqual(["s-c", "s-b", "s-a"]);
    });

    it("has pages", async () => {
      asPartnerAdmin();
      mockPartnerLoad({ integration: existingIntegration, sites: Array.from({ length: 60 }, (_, i) => site(`s-${i}`)) });
      render(<SecurityIntegration />);
      await screen.findByTestId("s1-site-s-0");
      expect(shown()).toHaveLength(50);
      fireEvent.click(screen.getByTestId("s1-sites-pager-next"));
      expect(shown()).toHaveLength(10);
    });
  });
});

describe("SecurityIntegration in another language", () => {
  beforeEach(async () => {
    await loadLocale("de-DE");
    await i18n.changeLanguage("de-DE");
  });
  afterEach(async () => { await i18n.changeLanguage("en"); });

  it("names the choice of an organization for a site", async () => {
    asPartnerAdmin();
    mockPartnerLoad({ integration: existingIntegration, sites: [discoveredSite] });
    render(<SecurityIntegration />);
    expect(await screen.findByRole("combobox", { name: "Breeze-Organisation von Acme Site" })).toBeInTheDocument();
  });
});

describe("SecurityIntegration: the connection's buttons keep the focus while they work", () => {
  const posts = (path: string) => fetchWithAuth.mock.calls.filter(([url, init]) => url === path && init?.method === "POST");
  /** The answer to one request comes when the test says so; the others as before. */
  const hold = (path: string, method = "POST") => {
    const waiting = held<Response>();
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      url === path && (init?.method ?? "GET") === method ? waiting.promise : base(url, init));
    return waiting.answer;
  };
  const press = (button: HTMLElement) => {
    act(() => button.focus());
    fireEvent.click(button);
    fireEvent.click(button);
  };
  beforeEach(() => {
    vi.clearAllMocks();
    asPartnerAdmin();
    useOrgStore.setState({ currentOrgId: null });
  });

  it.each([
    ["saved", () => jsonResponse({ data: existingIntegration })],
    ["refused", () => jsonResponse({ error: "No access" }, 400)],
  ])("Save: two presses send one request, and it can be pressed again once it was %s", async (_name, answer) => {
    mockPartnerLoad({ integration: existingIntegration });
    render(<SecurityIntegration />);
    const save = await screen.findByTestId("s1-save");
    const release = hold("/s1/integration");
    press(save);
    expectWaiting(save);
    await act(async () => release(answer()));
    await waitFor(() => expectReady(save));
    expect(save).toHaveFocus();
    expect(posts("/s1/integration")).toHaveLength(1);
  });

  it("the first connection: the emptied token does not switch the button off before the connection was read", async () => {
    mockPartnerLoad();
    render(<SecurityIntegration />);
    fireEvent.change(await screen.findByTestId("s1-name"), { target: { value: "Production" } });
    fireEvent.change(screen.getByTestId("s1-management-url"), { target: { value: "https://s1.example.com" } });
    fireEvent.change(screen.getByTestId("s1-api-token"), { target: { value: "token" } });
    const save = screen.getByTestId("s1-save");
    const release = hold("/s1/integration", "GET");
    press(save);
    await waitFor(() => expect(screen.getByTestId("s1-api-token")).toHaveValue(""));
    expectWaiting(save);
    await act(async () => release(jsonResponse({ data: existingIntegration })));
    await waitFor(() => expectReady(save));
    expect(save).toHaveFocus();
  });

  it("Sync: two presses send one request, and a refusal leaves the focus on it", async () => {
    mockPartnerLoad({ integration: existingIntegration });
    render(<SecurityIntegration />);
    const sync = await screen.findByTestId("s1-sync");
    const release = hold("/s1/sync");
    press(sync);
    expectWaiting(sync);
    await waitFor(() => expect(posts("/s1/sync")).toHaveLength(1));
    await act(async () => release(jsonResponse({ error: "No access" }, 400)));
    await waitFor(() => expectReady(sync));
    expect(sync).toHaveFocus();
    expect(posts("/s1/sync")).toHaveLength(1);
  });

  it("the results of Save and Sync are put into regions that were there before them", async () => {
    mockPartnerLoad({ integration: existingIntegration });
    render(<SecurityIntegration />);
    const save = await screen.findByTestId("s1-save");
    const saved = screen.getByTestId("s1-save-message");
    const synced = screen.getByTestId("s1-sync-message");
    for (const region of [saved, synced]) {
      expect(region).toHaveAttribute("role", "status");
      expect(region).toBeEmptyDOMElement();
    }
    const release = hold("/s1/integration");
    fireEvent.click(save);
    await act(async () => release(jsonResponse({ error: "No access" }, 400)));
    await waitFor(() => expect(saved).toHaveTextContent("No access"));
    const answer = hold("/s1/sync");
    fireEvent.click(screen.getByTestId("s1-sync"));
    await act(async () => answer(jsonResponse({ error: "Not now" }, 400)));
    await waitFor(() => expect(synced).toHaveTextContent("Not now"));
    expect(saved).toBeInTheDocument();
    expect(synced).toBeInTheDocument();
  });
});
