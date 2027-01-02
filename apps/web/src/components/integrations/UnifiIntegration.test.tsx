import {
  act,
  render,
  screen,
  waitFor,
  fireEvent,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n, loadLocale } from "@/lib/i18n";
import UnifiIntegration from "./UnifiIntegration";
import SyncHistoryCard from "./unifi/SyncHistoryCard";
import type { SyncRun } from "./unifi/unifiTypes";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";

vi.mock("../../stores/auth", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
}));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/navigation", () => ({ navigateTo: vi.fn() }));
vi.mock("../../lib/authScope", () => ({
  getJwtClaims: vi.fn(() => ({ scope: "partner" })),
  useJwtClaims: () => ({ status: "resolved", claims: { scope: "partner" } }),
  loginPathWithNext: vi.fn(() => "/login"),
}));

const fetchMock = vi.mocked(fetchWithAuth);

function res(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Error",
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

// A well-formed GET /devices cursor-mode body. `fetchAllDevices` walks
// `pagination.nextCursor` and seeds the count from `pagination.total`, so a mock
// that omits them is not merely terse — it now reads as genuine response drift,
// which is the point of the guard being tested.
function devicesBody(
  rows: unknown[],
  overrides: { nextCursor?: string | null; total?: number } = {},
) {
  return {
    data: rows,
    pagination: {
      nextCursor: overrides.nextCursor ?? null,
      total: overrides.total ?? rows.length,
    },
  };
}

// Route fetchWithAuth by URL; telemetry returns a caller-supplied response so each
// test can pick the failure mode.
function routeFetch(telemetry: Response) {
  fetchMock.mockImplementation((url: string) => {
    if (url === "/unifi")
      return Promise.resolve(res({ connected: true, status: "connected" }));
    if (url.startsWith("/orgs/sites"))
      return Promise.resolve(
        res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }] }),
      );
    if (url.startsWith("/orgs/organizations"))
      return Promise.resolve(res({ data: [{ id: "org-1", name: "Acme" }] }));
    if (url === "/unifi/mappings")
      return Promise.resolve(res({ mappings: [] }));
    if (url === "/unifi/sync-runs") return Promise.resolve(res({ runs: [] }));
    if (url === "/unifi/collectors")
      return Promise.resolve(res({ collectors: [] }));
    if (url.startsWith("/devices")) return Promise.resolve(res(devicesBody([])));
    if (url === "/unifi/hosts") return Promise.resolve(res({ hosts: [] }));
    if (url.startsWith("/unifi/telemetry")) return Promise.resolve(telemetry);
    return Promise.resolve(res({}));
  });
}

afterEach(() => vi.clearAllMocks());

describe("UnifiIntegration site mapping when the hosts fetch fails", () => {
  function routeHostsFailure(hostsRes: Response) {
    routeFetch(res({}, false, 500));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, ...rest: unknown[]) =>
      url === "/unifi/hosts"
        ? Promise.resolve(hostsRes)
        : (base as (u: string, ...r: unknown[]) => Promise<Response>)(url, ...rest),
    );
  }

  it("an auth failure names the rejected keys and points to the API keys card", async () => {
    routeHostsFailure(
      res(
        {
          success: false,
          message: "unauthorized",
          reason: "auth_failed",
          keys: [
            { id: "k1", label: "Independent", authFailure: true },
            { id: "k2", label: "Fabric", authFailure: true },
          ],
        },
        false,
        502,
      ),
    );
    render(<UnifiIntegration />);
    const box = await screen.findByTestId("unifi-mapping-error");
    expect(box.textContent).toContain("Independent");
    expect(box.textContent).toContain("Fabric");
    expect(box.textContent).toMatch(/rejected/i);
    expect(box.textContent).toMatch(/API keys/i);
    expect(box.textContent?.trim().toLowerCase()).not.toBe("unauthorized");
    expect(box.textContent).not.toMatch(/^unauthorized$/i);
    expect(within(box).getByTestId("unifi-mapping-error-keys-link")).toBeInTheDocument();
  });

  it("any other failure says the hosts could not be loaded, never the bare API word", async () => {
    routeHostsFailure(
      res(
        {
          success: false,
          message: "unauthorized",
          reason: "unavailable",
          keys: [{ id: "k1", label: "Independent", authFailure: false }],
        },
        false,
        502,
      ),
    );
    render(<UnifiIntegration />);
    const box = await screen.findByTestId("unifi-mapping-error");
    expect(box.textContent).toMatch(/could not be loaded/i);
    expect(box.textContent).not.toMatch(/unauthorized/i);
    expect(box.textContent).not.toContain("Independent");
    expect(screen.getByTestId("unifi-mapping-refresh")).toBeInTheDocument();
  });

  it("a 4xx refusal keeps its own first-party message", async () => {
    routeHostsFailure(
      res({ success: false, message: "Reconnect the integration." }, false, 400),
    );
    render(<UnifiIntegration />);
    const box = await screen.findByTestId("unifi-mapping-error");
    expect(box.textContent).toContain("Reconnect the integration.");
  });

  it("an older body with only a message still shows the generic text", async () => {
    routeHostsFailure(res({ success: false, message: "unauthorized" }, false, 502));
    render(<UnifiIntegration />);
    const box = await screen.findByTestId("unifi-mapping-error");
    expect(box.textContent).toMatch(/could not be loaded/i);
    expect(box.textContent).not.toMatch(/unauthorized/i);
  });
});

describe("UnifiIntegration connection-type chooser (not connected)", () => {
  it("offers cloud + self-hosted modes, and selecting self-hosted reveals the account label + Connect button", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi") return Promise.resolve(res({ connected: false }));
      return Promise.resolve(res({}));
    });
    render(<UnifiIntegration />);

    // Both mode toggles render on the not-connected screen; cloud is the default.
    await screen.findByTestId("unifi-connect-mode");
    expect(screen.getByTestId("unifi-connect-mode-cloud")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.getByTestId("unifi-connect-mode-self-hosted"),
    ).toHaveAttribute("aria-checked", "false");
    // Cloud form is shown by default; the self-hosted form is not.
    expect(screen.getByTestId("unifi-connect-cloud")).toBeInTheDocument();
    expect(screen.queryByTestId("unifi-connect-self-hosted")).toBeNull();

    // Switch to self-hosted → account label input + Connect button appear; cloud form hides.
    fireEvent.click(screen.getByTestId("unifi-connect-mode-self-hosted"));
    expect(screen.getByTestId("unifi-connect-self-hosted")).toBeInTheDocument();
    expect(screen.getByTestId("unifi-account-label-input")).toBeInTheDocument();
    expect(
      screen.getByTestId("unifi-connect-self-hosted-submit"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("unifi-connect-cloud")).toBeNull();
  });

  it("POSTs the account label to /unifi/connect-self-hosted and reloads status", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi") return Promise.resolve(res({ connected: false }));
      if (url === "/unifi/connect-self-hosted")
        return Promise.resolve(
          res({ connected: true, connectionType: "self_hosted" }),
        );
      return Promise.resolve(res({}));
    });
    render(<UnifiIntegration />);

    await screen.findByTestId("unifi-connect-mode");
    fireEvent.click(screen.getByTestId("unifi-connect-mode-self-hosted"));
    fireEvent.change(screen.getByTestId("unifi-account-label-input"), {
      target: { value: "Acme HQ" },
    });
    fireEvent.click(screen.getByTestId("unifi-connect-self-hosted-submit"));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => c[0] === "/unifi/connect-self-hosted",
      );
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({
        accountLabel: "Acme HQ",
      });
    });
  });
});

describe("UnifiIntegration self-hosted connected view", () => {
  it("hides cloud-only Sync now / mapping / history affordances when connectionType is self_hosted", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({
            connected: true,
            status: "connected",
            connectionType: "self_hosted",
          }),
        );
      return Promise.resolve(res({}));
    });
    render(<UnifiIntegration />);

    await screen.findByTestId("unifi-connected");
    expect(screen.queryByTestId("unifi-sync")).toBeNull();
    expect(screen.queryByTestId("unifi-mapping-card")).toBeNull();
    expect(screen.queryByTestId("unifi-history-card")).toBeNull();
    // Disconnect stays available for both connection types.
    expect(screen.getByTestId("unifi-disconnect")).toBeInTheDocument();
  });
});

describe("UnifiIntegration self-hosted controller mapping (Task D2)", () => {
  // Self-hosted connected view with one agent-discovered controller site.
  function routeSelfHosted() {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({
            connected: true,
            status: "connected",
            connectionType: "self_hosted",
          }),
        );
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(
          res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }] }),
        );
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(res({ data: [{ id: "org-1", name: "Acme" }] }));
      if (url === "/unifi/mappings")
        return Promise.resolve(res({ mappings: [] }));
      if (url === "/unifi/collectors")
        return Promise.resolve(res({ collectors: [] }));
      if (url.startsWith("/devices"))
        return Promise.resolve(
          res(
            devicesBody([
              {
                id: "agent-1",
                hostname: "edge-01",
                displayName: "Edge",
                siteId: "site-1",
              },
            ]),
          ),
        );
      if (url === "/unifi/controller-sites")
        return Promise.resolve(
          res({
            sites: [
              {
                collectorId: "col-1",
                localSiteId: "default",
                name: "Default",
                mapped: false,
              },
            ],
          }),
        );
      return Promise.resolve(res({ success: true }));
    });
  }

  it("renders a mapping row for each agent-discovered controller site", async () => {
    routeSelfHosted();
    render(<UnifiIntegration />);

    await screen.findByTestId("unifi-controller-mapping-card");
    const rows = await screen.findAllByTestId("unifi-controller-mapping-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Default");
    expect(rows[0]).toHaveTextContent("default");
    // Empty-state copy must not be showing when a site exists.
    expect(screen.queryByTestId("unifi-controller-mapping-empty")).toBeNull();
  });

  it("shows the empty-state copy when no controller sites are discovered yet", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({
            connected: true,
            status: "connected",
            connectionType: "self_hosted",
          }),
        );
      if (url === "/unifi/controller-sites")
        return Promise.resolve(res({ sites: [] }));
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(res(devicesBody([])));
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(res(devicesBody([])));
      if (url === "/unifi/mappings")
        return Promise.resolve(res({ mappings: [] }));
      if (url === "/unifi/collectors")
        return Promise.resolve(res({ collectors: [] }));
      if (url.startsWith("/devices")) return Promise.resolve(res(devicesBody([])));
      return Promise.resolve(res({ success: true }));
    });
    render(<UnifiIntegration />);

    const empty = await screen.findByTestId("unifi-controller-mapping-empty");
    expect(empty).toHaveTextContent("No sites discovered yet");
  });

  it("saves a mapping with the collector id as the sentinel unifiHostId", async () => {
    routeSelfHosted();
    render(<UnifiIntegration />);

    await screen.findByTestId("unifi-controller-mapping-card");
    // Wait for the Breeze-site <option> to populate before selecting.
    await screen.findAllByRole("option", { name: "HQ" });
    fireEvent.change(screen.getByTestId("unifi-controller-mapping-select"), {
      target: { value: "site-1" },
    });
    fireEvent.click(screen.getByTestId("unifi-controller-mapping-save"));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) =>
          c[0] === "/unifi/mappings" && (c[1] as RequestInit)?.method === "PUT",
      );
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string);
      expect(body.mappings).toEqual([
        {
          unifiHostId: "col-1",
          unifiSiteId: "default",
          unifiSiteName: "Default",
          siteId: "site-1",
        },
      ]);
    });
  });

  it("registers a controller via PUT /unifi/controllers with the chosen site, agent, url, and key", async () => {
    routeSelfHosted();
    render(<UnifiIntegration />);

    await screen.findByTestId("unifi-controller-form");
    await screen.findAllByRole("option", { name: "HQ" });
    fireEvent.change(screen.getByTestId("unifi-controller-url"), {
      target: { value: "https://192.168.1.1" },
    });
    fireEvent.change(screen.getByTestId("unifi-controller-site"), {
      target: { value: "site-1" },
    });
    fireEvent.change(screen.getByTestId("unifi-controller-agent"), {
      target: { value: "agent-1" },
    });
    fireEvent.change(screen.getByTestId("unifi-controller-key"), {
      target: { value: "secret-key" },
    });
    fireEvent.click(screen.getByTestId("unifi-controller-register"));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        (c) => c[0] === "/unifi/controllers",
      );
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({
        siteId: "site-1",
        collectorDeviceId: "agent-1",
        controllerUrl: "https://192.168.1.1",
        apiKey: "secret-key",
      });
    });
  });
});

describe("UnifiIntegration collector-agent dropdown labels (#3121)", () => {
  // The devices list endpoint returns `hostname` + `displayName` and has no
  // `name` field, so a picker keyed on `name` silently falls through to the raw
  // UUID for every row. Ids are deliberately UUID-shaped here so a regression
  // shows up as the user-visible symptom rather than a generic string mismatch.
  const AGENT_DEVICES = [
    {
      id: "6eae0f70-8da9-49ff-9e18-c241698975f3",
      hostname: "edge-01.acme.local",
      displayName: "HQ Edge Collector",
      siteId: "site-1",
    },
    {
      id: "9c1b2f44-1111-4222-8333-c44455566677",
      hostname: "closet-sw-02",
      displayName: null,
      siteId: "site-1",
    },
    // displayName: "" survives the device write schemas (no .min(1)/trim on
    // PATCH /devices or /devices/provision), so it must fall through to
    // hostname — a blank <option> is worse than the UUID this fix removes.
    {
      id: "1f2e3d4c-5b6a-4798-8899-aabbccddeeff",
      hostname: "blank-name-host",
      displayName: "",
      siteId: "site-1",
    },
    // Different site: must be filtered OUT once site-1 is chosen.
    {
      id: "77778888-9999-4aaa-8bbb-cccddd000111",
      hostname: "branch-01",
      displayName: "Branch Router",
      siteId: "site-2",
    },
  ];
  const SITE_1_AGENTS = AGENT_DEVICES.filter((d) => d.siteId === "site-1");
  const OTHER_SITE_AGENT = AGENT_DEVICES[3];

  function optionLabels(select: HTMLElement): string[] {
    return within(select)
      .getAllByRole("option")
      .map((o) => o.textContent?.trim() ?? "");
  }

  it("labels the self-hosted controller agent picker by displayName, falling back to hostname", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({
            connected: true,
            status: "connected",
            connectionType: "self_hosted",
          }),
        );
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(
          res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }] }),
        );
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(res({ data: [{ id: "org-1", name: "Acme" }] }));
      if (url === "/unifi/mappings")
        return Promise.resolve(res({ mappings: [] }));
      if (url === "/unifi/collectors")
        return Promise.resolve(res({ collectors: [] }));
      if (url === "/unifi/controller-sites")
        return Promise.resolve(res({ sites: [] }));
      if (url.startsWith("/devices"))
        return Promise.resolve(res(devicesBody(AGENT_DEVICES)));
      return Promise.resolve(res({ success: true }));
    });
    render(<UnifiIntegration />);

    // Pick the site first: that is the real user journey, it enables the agent
    // select, and it is the only way the siteId filter branch is exercised.
    await screen.findAllByRole("option", { name: "HQ" });
    fireEvent.change(screen.getByTestId("unifi-controller-site"), {
      target: { value: "site-1" },
    });
    const select = await screen.findByTestId("unifi-controller-agent");
    expect((select as HTMLSelectElement).disabled).toBe(false);

    await waitFor(() =>
      expect(optionLabels(select)).toContain("HQ Edge Collector"),
    );
    // No displayName → hostname; empty-string displayName → hostname too.
    expect(optionLabels(select)).toContain("closet-sw-02");
    expect(optionLabels(select)).toContain("blank-name-host");
    // Never a UUID, and never a blank label.
    for (const device of AGENT_DEVICES) {
      expect(optionLabels(select)).not.toContain(device.id);
    }
    // The site filter still applies — an agent at another site is not offered.
    expect(optionLabels(select)).not.toContain(OTHER_SITE_AGENT.displayName);
    // Values stay the device id — only the label changed.
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => (o as HTMLOptionElement).value),
    ).toEqual(expect.arrayContaining(SITE_1_AGENTS.map((d) => d.id)));
  });

  it("labels the per-console collector agent picker by displayName, falling back to hostname", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(res({ connected: true, status: "connected" }));
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(
          res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }] }),
        );
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(res({ data: [{ id: "org-1", name: "Acme" }] }));
      if (url === "/unifi/mappings")
        return Promise.resolve(res({ mappings: [] }));
      if (url === "/unifi/sync-runs") return Promise.resolve(res({ runs: [] }));
      if (url === "/unifi/collectors")
        return Promise.resolve(res({ collectors: [] }));
      if (url === "/unifi/hosts")
        return Promise.resolve(
          res({
            hosts: [
              { id: "host-1", name: "UDM Pro", model: "UDMPRO", sites: [] },
            ],
          }),
        );
      if (url.startsWith("/devices"))
        return Promise.resolve(res(devicesBody(AGENT_DEVICES)));
      return Promise.resolve(res({ success: true }));
    });
    render(<UnifiIntegration />);

    await screen.findAllByRole("option", { name: "HQ" });
    fireEvent.change(screen.getByTestId("unifi-collector-site"), {
      target: { value: "site-1" },
    });
    const select = await screen.findByTestId("unifi-collector-agent");
    expect((select as HTMLSelectElement).disabled).toBe(false);

    await waitFor(() =>
      expect(optionLabels(select)).toContain("HQ Edge Collector"),
    );
    expect(optionLabels(select)).toContain("closet-sw-02");
    expect(optionLabels(select)).toContain("blank-name-host");
    for (const device of AGENT_DEVICES) {
      expect(optionLabels(select)).not.toContain(device.id);
    }
    expect(optionLabels(select)).not.toContain(OTHER_SITE_AGENT.displayName);
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => (o as HTMLOptionElement).value),
    ).toEqual(expect.arrayContaining(SITE_1_AGENTS.map((d) => d.id)));
  });

  // devices.hostname is NOT NULL, so this row cannot come from a healthy API —
  // it stands in for the response-shape drift that caused #3121. The id is a
  // deliberate last resort, but it must not be silent: a warning is what makes
  // the next drift visible instead of shipping UUIDs to users again.
  it("warns and falls back to the device id when both name fields are missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const nameless = {
      id: "deadbeef-0000-4000-8000-000000000001",
      hostname: null,
      displayName: null,
      siteId: "site-1",
    };
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({
            connected: true,
            status: "connected",
            connectionType: "self_hosted",
          }),
        );
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(
          res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }] }),
        );
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(res({ data: [{ id: "org-1", name: "Acme" }] }));
      if (url === "/unifi/mappings")
        return Promise.resolve(res({ mappings: [] }));
      if (url === "/unifi/collectors")
        return Promise.resolve(res({ collectors: [] }));
      if (url === "/unifi/controller-sites")
        return Promise.resolve(res({ sites: [] }));
      if (url.startsWith("/devices"))
        return Promise.resolve(res(devicesBody([nameless])));
      return Promise.resolve(res({ success: true }));
    });
    render(<UnifiIntegration />);

    const select = await screen.findByTestId("unifi-controller-agent");
    await waitFor(() => expect(optionLabels(select)).toContain(nameless.id));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("neither displayName nor hostname"),
      nameless.id,
    );
    warn.mockRestore();
  });
});

describe("UnifiIntegration agent-list integrity (#3121 follow-ups)", () => {
  // Self-hosted connected view. `devicesFor` receives the requested URL so a
  // test can serve a multi-page cursor walk, which is what fetchAllDevices does.
  function routeWithDevices(devicesFor: (url: string) => Response) {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({
            connected: true,
            status: "connected",
            connectionType: "self_hosted",
          }),
        );
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(
          res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }] }),
        );
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(res({ data: [{ id: "org-1", name: "Acme" }] }));
      if (url === "/unifi/mappings")
        return Promise.resolve(res({ mappings: [] }));
      if (url === "/unifi/collectors")
        return Promise.resolve(res({ collectors: [] }));
      if (url === "/unifi/controller-sites")
        return Promise.resolve(res({ sites: [] }));
      if (url.startsWith("/devices"))
        return Promise.resolve(devicesFor(url));
      return Promise.resolve(res({ success: true }));
    });
  }

  /** Serve one fixed body for every device page. */
  function staticDevices(payload: unknown, ok = true) {
    return () => res(payload, ok);
  }

  function agentOptions(select: HTMLElement): string[] {
    return within(select)
      .getAllByRole("option")
      .map((o) => (o as HTMLOptionElement).value)
      .filter((v) => v !== "");
  }

  function agentTexts(select: HTMLElement): string[] {
    return within(select)
      .getAllByRole("option")
      .map((o) => o.textContent?.trim() ?? "");
  }

  describe("the full fleet is reachable, not one capped page", () => {
    it("walks the cursor so agents beyond the first page are selectable", async () => {
      // The picker filters by site CLIENT-side, so a single capped page meant a
      // partner past the ceiling could never reach their agent — the same
      // "my agent isn't in the list" symptom #3121 produced.
      routeWithDevices((url) =>
        url.includes("cursor=page2")
          ? res(
              devicesBody(
                [
                  {
                    id: "agent-2",
                    hostname: "far-edge",
                    displayName: "Far Edge",
                    siteId: "site-1",
                  },
                ],
                { nextCursor: null, total: 2 },
              ),
            )
          : res(
              devicesBody(
                [
                  {
                    id: "agent-1",
                    hostname: "near-edge",
                    displayName: "Near Edge",
                    siteId: "site-1",
                  },
                ],
                { nextCursor: "page2", total: 2 },
              ),
            ),
      );
      render(<UnifiIntegration />);

      const select = await screen.findByTestId("unifi-controller-agent");
      // The second page's agent must be present — that is the whole point.
      await waitFor(() =>
        expect(agentOptions(select)).toEqual(["agent-1", "agent-2"]),
      );
      expect(agentTexts(select)).toContain("Far Edge");
      // A completed walk is not truncation.
      expect(screen.queryByTestId("unifi-agents-truncated")).toBeNull();
      expect(screen.queryByTestId("unifi-details-error")).toBeNull();
    });

    it("excludes decommissioned devices from the collector candidates", async () => {
      routeWithDevices(staticDevices(devicesBody([])));
      render(<UnifiIntegration />);

      await screen.findByTestId("unifi-controller-agent");
      await waitFor(() => {
        const call = fetchMock.mock.calls.find((c) =>
          String(c[0]).startsWith("/devices"),
        );
        expect(call).toBeTruthy();
        // The route only includes decommissioned rows when explicitly asked;
        // a decommissioned box is not a collector candidate.
        expect(String(call![0])).not.toContain("includeDecommissioned=true");
      });
    });

    it("warns when the walk hits its safety ceiling", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // A stuck cursor — the server keeps handing back a next page forever.
      // The walker stops at MAX_PAGES and must say the list is unreliable.
      routeWithDevices(() =>
        res(
          devicesBody(
            [
              {
                id: "agent-1",
                hostname: "edge-01",
                displayName: "Edge",
                siteId: "site-1",
              },
            ],
            { nextCursor: "always-more", total: 99999 },
          ),
        ),
      );
      render(<UnifiIntegration />);

      const note = await screen.findByTestId("unifi-agents-truncated");
      expect(note).toHaveTextContent(/incomplete/i);
      // Truncation is not a failure — it must not raise the error banner.
      expect(screen.queryByTestId("unifi-details-error")).toBeNull();
      warn.mockRestore();
    });
  });

  describe("response-shape drift is surfaced, not swallowed", () => {
    it("reports an error when the body carries no recognizable list (HTTP 200)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // An error body served with HTTP 200. `res.ok` is true, so the old code
      // unwrapped it to [] and pushed nothing to `failed` — an empty picker
      // with no explanation anywhere.
      routeWithDevices(staticDevices({ error: "something went wrong" }));
      render(<UnifiIntegration />);

      const err = await screen.findByTestId("unifi-details-error");
      expect(err).toHaveTextContent(/agent devices/i);
      expect(agentOptions(screen.getByTestId("unifi-controller-agent"))).toEqual(
        [],
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("response drift"),
        expect.stringContaining("no pagination total"),
      );
      warn.mockRestore();
    });

    it("reports an error when device rows carry neither hostname nor displayName", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // Literally the #3121 shape: rows arrive, but under a field name this
      // component does not read. It used to render UUIDs; now it says so.
      routeWithDevices(
        staticDevices(
          devicesBody([
            { id: "6eae0f70-8da9-49ff-9e18-c241698975f3", name: "Edge" },
          ]),
        ),
      );
      render(<UnifiIntegration />);

      const err = await screen.findByTestId("unifi-details-error");
      expect(err).toHaveTextContent(/agent devices/i);
      expect(agentOptions(screen.getByTestId("unifi-controller-agent"))).toEqual(
        [],
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("response drift"),
        expect.stringContaining("lack id/hostname/displayName"),
      );
      warn.mockRestore();
    });

    it("reports PARTIAL drift rather than silently dropping the bad rows", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // One good row, one drifted. An all-or-nothing guard would pass this
      // through with the bad row filtered out — a shorter list and no signal,
      // which is harder to notice than a total failure.
      routeWithDevices(
        staticDevices(
          devicesBody([
            {
              id: "agent-1",
              hostname: "edge-01",
              displayName: "Edge",
              siteId: "site-1",
            },
            { id: "agent-2", name: "Renamed Field" },
          ]),
        ),
      );
      render(<UnifiIntegration />);

      const err = await screen.findByTestId("unifi-details-error");
      expect(err).toHaveTextContent(/agent devices/i);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("response drift"),
        expect.stringContaining("1 of 2 device rows"),
      );
      warn.mockRestore();
    });

    it("reports drift for a row missing its id, which is what the save submits", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      routeWithDevices(
        staticDevices(
          devicesBody([{ hostname: "edge-01", displayName: "Edge" }]),
        ),
      );
      render(<UnifiIntegration />);

      await screen.findByTestId("unifi-details-error");
      expect(agentOptions(screen.getByTestId("unifi-controller-agent"))).toEqual(
        [],
      );
      warn.mockRestore();
    });

    it("does NOT report an error for a genuinely empty fleet", async () => {
      // The guard must stay quiet when a partner simply has no devices —
      // otherwise it is noise and gets ignored, which defeats the point.
      routeWithDevices(staticDevices(devicesBody([], { total: 0 })));
      render(<UnifiIntegration />);

      await screen.findByTestId("unifi-controller-agent");
      await waitFor(() =>
        expect(screen.queryByTestId("unifi-details-error")).toBeNull(),
      );
      expect(screen.queryByTestId("unifi-agents-truncated")).toBeNull();
    });

    it("treats a bare { devices: [...] } envelope as drift (no deployed shape returns it, per #778)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      routeWithDevices(
        staticDevices({
          devices: [
            {
              id: "agent-1",
              hostname: "edge-01",
              displayName: "Edge",
              siteId: "site-1",
            },
          ],
        }),
      );
      render(<UnifiIntegration />);

      await screen.findByTestId("unifi-details-error");
      warn.mockRestore();
    });

    it("does not leave a stale truncation notice after a failed reload", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // A notice asserting the list was cut short is a positive factual claim;
      // it must not survive a reload that loaded nothing at all.
      routeWithDevices(staticDevices({ error: "boom" }));
      render(<UnifiIntegration />);

      await screen.findByTestId("unifi-details-error");
      expect(screen.queryByTestId("unifi-agents-truncated")).toBeNull();
      warn.mockRestore();
    });
  });

  describe("agent status is visible in the picker", () => {
    it("annotates a non-online agent so an offline collector is not picked blind", async () => {
      routeWithDevices(
        staticDevices(
          devicesBody([
            {
              id: "agent-on",
              hostname: "edge-01",
              displayName: "Edge",
              siteId: "site-1",
              status: "online",
            },
            {
              id: "agent-off",
              hostname: "closet-sw",
              displayName: "Closet",
              siteId: "site-1",
              status: "offline",
            },
            {
              id: "agent-maint",
              hostname: "spare",
              displayName: "Spare",
              siteId: "site-1",
              status: "maintenance",
            },
          ]),
        ),
      );
      render(<UnifiIntegration />);

      const select = await screen.findByTestId("unifi-controller-agent");
      // Status text comes from the `devices` namespace, so it localizes with
      // the rest of the UI rather than leaking the raw enum.
      await waitFor(() =>
        expect(agentTexts(select)).toEqual(
          expect.arrayContaining([
            "Edge",
            "Closet (Offline)",
            "Spare (Maintenance)",
          ]),
        ),
      );
    });
  });
});

describe("UnifiIntegration deep-telemetry error surfacing", () => {
  it("shows the backend error message on a failed telemetry load (not a silent empty panel)", async () => {
    routeFetch(res({ error: "Access to this site denied" }, false, 403));
    render(<UnifiIntegration />);

    const select = await screen.findByTestId("unifi-telemetry-site");
    // The <option> populates after loadDetails resolves; wait for it before
    // selecting, else the change is a no-op against a not-yet-present value.
    await screen.findByRole("option", { name: "HQ" });
    fireEvent.change(select, { target: { value: "site-1" } });

    const err = await screen.findByTestId("unifi-telemetry-error");
    expect(err).toHaveTextContent("Access to this site denied");
    // The data tables must NOT render when the request failed.
    expect(screen.queryByTestId("unifi-telemetry-devices")).toBeNull();
  });

  it("renders telemetry tables on success", async () => {
    routeFetch(
      res({
        devices: [
          {
            id: "d1",
            unifiDeviceId: "ud1",
            name: "AP",
            mac: "aa:bb",
            numClients: 2,
            isStale: false,
            poePorts: [],
          },
        ],
        clients: [],
      }),
    );
    render(<UnifiIntegration />);

    const select = await screen.findByTestId("unifi-telemetry-site");
    // The <option> populates after loadDetails resolves; wait for it before
    // selecting, else the change is a no-op against a not-yet-present value.
    await screen.findByRole("option", { name: "HQ" });
    fireEvent.change(select, { target: { value: "site-1" } });

    await waitFor(() =>
      expect(screen.getByTestId("unifi-telemetry-devices")).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("unifi-telemetry-error")).toBeNull();
  });
});

describe("SyncHistoryCard unmapped sites column", () => {
  const run = (
    id: string,
    sitesUnmapped: number | null | undefined,
  ): SyncRun => ({
    id,
    trigger: "manual",
    status: "success",
    startedAt: "2026-11-08T10:00:00Z",
    finishedAt: null,
    hostsSeen: 1,
    devicesCreated: 0,
    devicesUpdated: 0,
    devicesUnchanged: 0,
    devicesRemoved: 0,
    error: null,
    sitesUnmapped,
  });

  it("renders the count, and an em dash for null or missing", () => {
    render(
      <SyncHistoryCard
        syncRuns={[run("a", 3), run("b", null), run("c", undefined)]}
      />,
    );
    const cells = screen.getAllByTestId("unifi-sync-run-unmapped");
    expect(cells.map((c) => c.textContent)).toEqual(["3", "—", "—"]);
  });
});

describe("UnifiIntegration collector agent location default", () => {
  // Self-hosted view: one internal org with one site, one customer org.
  function routeInternalOrg() {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({ connected: true, status: "connected", connectionType: "self_hosted" }),
        );
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(
          res({
            data: [
              { id: "site-cust", name: "Branch", orgId: "org-cust" },
              { id: "site-int", name: "Office", orgId: "org-int" },
            ],
          }),
        );
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(
          res({
            data: [
              { id: "org-cust", name: "Acme", type: "customer" },
              { id: "org-int", name: "Our MSP", type: "internal" },
            ],
          }),
        );
      if (url === "/unifi/mappings") return Promise.resolve(res({ mappings: [] }));
      if (url === "/unifi/collectors") return Promise.resolve(res({ collectors: [] }));
      if (url === "/unifi/controller-sites") return Promise.resolve(res({ sites: [] }));
      if (url.startsWith("/devices"))
        return Promise.resolve(
          res(devicesBody([{ id: "agent-1", hostname: "edge-01", displayName: "Edge", siteId: "site-int" }])),
        );
      return Promise.resolve(res({ success: true }));
    });
  }
  const siteSelect = () => screen.getByTestId("unifi-controller-site") as HTMLSelectElement;

  it("preselects the internal org's only site from the org rows' type", async () => {
    routeInternalOrg();
    render(<UnifiIntegration />);
    await waitFor(() => expect(siteSelect().value).toBe("site-int"));
  });

  it("preselects it again for the next controller after a registration", async () => {
    routeInternalOrg();
    render(<UnifiIntegration />);
    await waitFor(() => expect(siteSelect().value).toBe("site-int"));
    fireEvent.change(screen.getByTestId("unifi-controller-url"), {
      target: { value: "https://controller.example:8443" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("unifi-controller-agent").querySelector('option[value="agent-1"]')).not.toBeNull(),
    );
    fireEvent.change(screen.getByTestId("unifi-controller-agent"), { target: { value: "agent-1" } });
    fireEvent.change(screen.getByTestId("unifi-controller-key"), { target: { value: "K" } });
    fireEvent.click(screen.getByTestId("unifi-controller-register"));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => c[0] === "/unifi/controllers")).toBe(true),
    );
    await waitFor(() =>
      expect((screen.getByTestId("unifi-controller-url") as HTMLInputElement).value).toBe(""),
    );
    expect(siteSelect().value).toBe("site-int");
  });
});

describe("UnifiIntegration: mappings that were not read, and disconnect", () => {
  const SAVED = {
    id: "map-1", unifiHostId: "h1", unifiSiteId: "s1", unifiHostName: "Console",
    unifiSiteName: "Main", siteId: "site-1", orgId: "org-1",
  };
  const putBodies = () =>
    fetchMock.mock.calls
      .filter((c) => c[0] === "/unifi/mappings" && (c[1] as RequestInit | undefined)?.method === "PUT")
      .map((c) => JSON.parse((c[1] as RequestInit).body as string));

  function route(connectionType: "cloud" | "self_hosted", mappings: () => Response | Promise<Response>) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/unifi")
        return Promise.resolve(res({ connected: true, status: "connected", connectionType }));
      if (url.startsWith("/orgs/sites"))
        return Promise.resolve(res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }] }));
      if (url.startsWith("/orgs/organizations"))
        return Promise.resolve(res({ data: [{ id: "org-1", name: "Acme" }] }));
      if (url === "/unifi/mappings" && init?.method === "PUT") return Promise.resolve(res({ success: true }));
      if (url === "/unifi/mappings") return Promise.resolve(mappings());
      if (url === "/unifi/collectors") return Promise.resolve(res({ collectors: [] }));
      if (url === "/unifi/sync-runs") return Promise.resolve(res({ runs: [] }));
      if (url.startsWith("/devices")) return Promise.resolve(res(devicesBody([])));
      if (url === "/unifi/hosts")
        return Promise.resolve(res({ hosts: [{ id: "h1", name: "Console", sites: [{ id: "s1", name: "Main" }] }] }));
      if (url === "/unifi/controller-sites")
        return Promise.resolve(res({ sites: [
          { collectorId: "h1", localSiteId: "s1", name: "Main", mapped: true },
          { collectorId: "h1", localSiteId: "s2", name: "Annex", mapped: false },
        ] }));
      return Promise.resolve(res({ success: true }));
    });
  }

  it.each([
    ["cloud", "unifi-mapping"],
    ["self_hosted", "unifi-controller-mapping"],
  ] as const)("%s: a failed read shows the error with Retry, no picker and no Save", async (type, prefix) => {
    let mappings = () => res({ error: "boom" }, false, 500);
    route(type, () => mappings());
    render(<UnifiIntegration />);
    expect(await screen.findByTestId(`${prefix}-load-error`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${prefix}-save`)).toBeNull();
    expect(screen.queryAllByTestId(`${prefix}-select`)).toHaveLength(0);

    mappings = () => res({ mappings: [SAVED] });
    fireEvent.click(screen.getByTestId(`${prefix}-load-error-retry`));
    const selects = await screen.findAllByTestId(`${prefix}-select`);
    expect(selects[0]).toHaveValue("site-1");
    expect(putBodies()).toEqual([]);
  });

  it("a network failure of the reads leaves no mapping form either", async () => {
    route("self_hosted", () => Promise.reject(new Error("down")));
    render(<UnifiIntegration />);
    expect(await screen.findByTestId("unifi-controller-mapping-load-error")).toBeInTheDocument();
    expect(screen.queryByTestId("unifi-controller-mapping-save")).toBeNull();
  });

  it("self-hosted: Save names the mapping that was cleared and nothing else", async () => {
    const other = { ...SAVED, id: "map-gone", unifiSiteId: "not-listed" };
    route("self_hosted", () => res({ mappings: [SAVED, other] }));
    render(<UnifiIntegration />);
    const selects = await screen.findAllByTestId("unifi-controller-mapping-select");
    await waitFor(() => expect(selects[0]).toHaveValue("site-1"));
    fireEvent.change(selects[0]!, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("unifi-controller-mapping-save"));
    await waitFor(() => expect(putBodies()).toHaveLength(1));
    expect(putBodies()[0]).toEqual({ mappings: [], removeMappingIds: ["map-1"] });
  });

  it("Disconnect asks first and names what is deleted", async () => {
    route("cloud", () => res({ mappings: [SAVED] }));
    const posts = () => fetchMock.mock.calls.filter((c) => c[0] === "/unifi/disconnect");
    render(<UnifiIntegration />);
    fireEvent.click(await screen.findByTestId("unifi-disconnect"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/API keys/i);
    expect(dialog).toHaveTextContent(/site mappings/i);
    expect(posts()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId("unifi-disconnect"));
    fireEvent.click(await screen.findByTestId("unifi-disconnect-confirm"));
    await waitFor(() => expect(posts()).toHaveLength(1));
  });
});

describe("UnifiIntegration: sync now and removing a collector (cloud)", () => {
  const BEFORE = { connected: true, status: "connected", lastSyncAt: "2026-06-18T12:00:00.000Z", lastSyncStatus: "success", lastSyncError: null };
  const COLLECTOR = {
    id: "col-1", unifiHostId: "host:1", siteId: "site-1", collectorDeviceId: "agent-1", controllerUrl: "https://192.0.2.1",
    isEnabled: true, status: "connected", firmwareOk: true, lastPollAt: null, lastPollStatus: null, lastPollError: null,
  };
  let status: Record<string, unknown>;
  let runs: unknown[];
  let deleteAnswer: Response;
  const run = (over: Record<string, unknown> = {}) => ({
    id: "run-1", startedAt: "2026-06-19T12:00:00.000Z", trigger: "manual", status: "success", error: null,
    hostsSeen: 1, devicesCreated: 0, devicesUpdated: 0, devicesUnchanged: 0, devicesRemoved: 0, ...over,
  });
  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const said = (message: string) => vi.mocked(showToast).mock.calls.some(([toast]) => toast.message === message);

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    status = BEFORE;
    runs = [];
    deleteAnswer = res({ success: true });
    routeFetch(res({ devices: [], clients: [] }));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => {
      if (url === "/unifi") return Promise.resolve(res(status));
      if (url === "/unifi/sync") return Promise.resolve(res({ success: true }));
      if (url === "/unifi/sync-runs") return Promise.resolve(res({ runs }));
      if (url === "/unifi/collectors") return Promise.resolve(res({ collectors: [COLLECTOR, { ...COLLECTOR, id: "col-3", unifiHostId: "host-3", controllerUrl: "https://192.0.2.3" }] }));
      if (init?.method === "DELETE") return Promise.resolve(deleteAnswer);
      if (url === "/unifi/hosts")
        return Promise.resolve(res({
          hosts: [
            { id: "host:1", name: "UDM Pro", model: "UDMPRO", sites: [{ id: "s1", name: "Main" }] },
            { id: "host-2", name: "UDM Annex", model: "UDM", sites: [] },
            { id: "host-3", name: "UDM Depot", model: "UDM", sites: [] },
          ],
        }));
      return base(url, init);
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const syncEnds = async (next: Record<string, unknown>) => {
    fireEvent.click(await screen.findByTestId("unifi-sync"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: "UniFi sync started" })));
    expect(screen.getByTestId("unifi-sync")).toBeDisabled();
    status = { ...BEFORE, lastSyncAt: "2026-06-19T12:00:00.000Z", ...next };
    runs = [run({ status: next.lastSyncStatus ?? "success", error: next.lastSyncError ?? null })];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
  };

  it("says in another language that an empty key keeps the stored one", async () => {
    await loadLocale("de-DE");
    await i18n.changeLanguage("de-DE");
    try {
      render(<UnifiIntegration />);
      expect((await screen.findAllByText(/\(leer lassen, um den Schlüssel zu behalten\)$/)).length).toBeGreaterThan(0);
      expect(screen.queryByText(/leave blank/)).not.toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage("en"); });
    }
  });

  it("waits for the sync, shows its result and keeps what was typed", async () => {
    render(<UnifiIntegration />);
    const urls = await screen.findAllByTestId("unifi-collector-url");
    await waitFor(() => expect(urls[2]).toHaveValue("https://192.0.2.3"));
    fireEvent.change(urls[2]!, { target: { value: "https://192.0.2.9" } });
    expect(screen.getByTestId("unifi-history-empty")).toBeInTheDocument();

    await syncEnds({});
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success", message: "UniFi sync finished" })));
    expect(screen.getAllByTestId("unifi-history-row")).toHaveLength(1);
    expect(screen.getAllByTestId("unifi-collector-url")[2]).toHaveValue("https://192.0.2.9");
    expect(screen.getByTestId("unifi-sync")).toBeEnabled();
  });

  it.each([
    [{ lastSyncStatus: "failed", lastSyncError: "Console offline" }, "error", "UniFi sync failed: Console offline"],
    [{ lastSyncStatus: "partial", lastSyncError: "One key failed" }, "warning", "UniFi sync finished with gaps: One key failed"],
  ])("says how a sync ended that did not go well: %o", async (next, type, message) => {
    render(<UnifiIntegration />);
    await syncEnds(next);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type, message })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: "UniFi sync finished" }));
  });

  it("waits for the requested sync when a scheduled one ends first", async () => {
    runs = [run({ id: "old-manual" })];
    render(<UnifiIntegration />);
    fireEvent.click(await screen.findByTestId("unifi-sync"));
    await waitFor(() => expect(said("UniFi sync started")).toBe(true));
    status = { ...BEFORE, lastSyncAt: "2026-06-19T12:00:00.000Z", lastSyncStatus: "failed", lastSyncError: "Scheduled trouble" };
    runs = [run({ id: "sched", trigger: "scheduled", status: "failed", error: "Scheduled trouble" }), run({ id: "old-manual" })];
    await wait(6100);
    expect(screen.getByTestId("unifi-sync")).toBeDisabled();
    expect(said("UniFi sync failed: Scheduled trouble")).toBe(false);

    status = { ...BEFORE, lastSyncAt: "2026-06-19T12:01:00.000Z" };
    runs = [run({ id: "new-manual" }), ...runs];
    await wait(3100);
    await waitFor(() => expect(said("UniFi sync finished")).toBe(true));
    expect(screen.getAllByTestId("unifi-history-row")).toHaveLength(3);
  });

  it("does not take a sync that ended before the click for the new one when the reads before the click fail", async () => {
    render(<UnifiIntegration />);
    const button = await screen.findByTestId("unifi-sync");
    await screen.findByTestId("unifi-history-empty");
    await screen.findAllByTestId("unifi-collector-url");
    // A sync of the last minutes, since the page was opened.
    status = { ...BEFORE, lastSyncAt: "2026-06-19T11:59:00.000Z" };
    runs = [run({ id: "minutes-ago" })];
    const base = fetchMock.getMockImplementation()!;
    let posted = false;
    fetchMock.mockImplementation((url, init) => {
      if (url === "/unifi/sync") posted = true;
      if (!posted && (url === "/unifi" || url === "/unifi/sync-runs")) return Promise.resolve(res({ error: "busy" }, false, 503));
      return base(url, init);
    });
    fireEvent.click(button);
    await waitFor(() => expect(said("UniFi sync started")).toBe(true));
    await wait(6100);
    expect(said("UniFi sync finished")).toBe(false);

    status = { ...BEFORE, lastSyncAt: "2026-06-19T12:01:00.000Z" };
    runs = [run({ id: "new-manual" }), ...runs];
    await wait(3100);
    await waitFor(() => expect(said("UniFi sync finished")).toBe(true));
  });

  it("reports a sync that failed without leaving a row in the history", async () => {
    render(<UnifiIntegration />);
    fireEvent.click(await screen.findByTestId("unifi-sync"));
    await waitFor(() => expect(said("UniFi sync started")).toBe(true));
    status = { ...BEFORE, lastSyncAt: "2026-06-19T12:00:00.000Z", lastSyncStatus: "failed", lastSyncError: "Could not be saved" };
    await wait(3100);
    await waitFor(() => expect(said("UniFi sync failed: Could not be saved")).toBe(true));
  });

  it("does not call a sync finished when UniFi was disconnected elsewhere", async () => {
    render(<UnifiIntegration />);
    await screen.findByTestId("unifi-sync");
    fireEvent.click(screen.getByTestId("unifi-sync"));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    status = { connected: false };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(await screen.findByTestId("unifi-connect-mode")).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: "UniFi sync finished" }));
  });

  it("leaves the telemetry on the site picked while a collector was being removed", async () => {
    const base = fetchMock.getMockImplementation()!;
    let removed: (r: Response) => void = () => undefined;
    fetchMock.mockImplementation((url, init) => {
      if (init?.method === "DELETE") return new Promise<Response>((resolve) => { removed = resolve; });
      if (String(url).startsWith("/orgs/sites"))
        return Promise.resolve(res({ data: [{ id: "site-1", name: "HQ", orgId: "org-1" }, { id: "site-2", name: "Annex", orgId: "org-1" }] }));
      return base(url, init);
    });
    render(<UnifiIntegration />);
    fireEvent.click((await screen.findAllByTestId("unifi-collector-remove"))[0]!);
    const picker = await screen.findByTestId("unifi-telemetry-site");
    await waitFor(() => expect(within(picker).getByRole("option", { name: /Annex/ })).toBeInTheDocument());
    fireEvent.change(picker, { target: { value: "site-1" } });
    fireEvent.click(await screen.findByTestId("unifi-collector-remove-confirm"));
    fireEvent.change(picker, { target: { value: "site-2" } });
    await act(async () => removed(res({ success: true })));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(picker).toHaveValue("site-2");
  });

  it("removes a collector after a question that names the console and says what stops", async () => {
    render(<UnifiIntegration />);
    const rows = await screen.findAllByTestId("unifi-collector-row");
    // Only a console that has a collector offers it.
    await waitFor(() => expect(within(rows[0]!).getByTestId("unifi-collector-remove")).toBeInTheDocument());
    expect(within(rows[1]!).queryByTestId("unifi-collector-remove")).toBeNull();
    fireEvent.change(within(rows[2]!).getByTestId("unifi-collector-url"), { target: { value: "https://192.0.2.9" } });

    fireEvent.click(within(rows[0]!).getByTestId("unifi-collector-remove"));
    const question = await screen.findByTestId("unifi-collector-remove-dialog");
    expect(question).toHaveTextContent("Breeze stops reading the controller at https://192.0.2.1 for UDM Pro.");
    for (const text of ["network map data", "deleted"]) expect(question).toHaveTextContent(text);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("unifi-collector-remove-confirm"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/unifi/collectors/host%3A1", { method: "DELETE" }));
    await waitFor(() => expect(screen.getAllByTestId("unifi-collector-remove")).toHaveLength(1));
    const after = screen.getAllByTestId("unifi-collector-url");
    expect(after[0]).toHaveValue("");
    expect(after[2]).toHaveValue("https://192.0.2.9");
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success", message: "Deep telemetry removed from UDM Pro" }));
  });

  it("keeps the collector when the server refuses to remove it, and when the question is cancelled", async () => {
    deleteAnswer = res({ error: "Not allowed" }, false, 403);
    render(<UnifiIntegration />);
    fireEvent.click((await screen.findAllByTestId("unifi-collector-remove"))[0]!);
    await screen.findByTestId("unifi-collector-remove-dialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);

    fireEvent.click(screen.getAllByTestId("unifi-collector-remove")[0]!);
    fireEvent.click(await screen.findByTestId("unifi-collector-remove-confirm"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: "Not allowed" })));
    expect(screen.getAllByTestId("unifi-collector-remove")[0]).toBeEnabled();
    expect(screen.getAllByTestId("unifi-collector-url")[0]).toHaveValue("https://192.0.2.1");
  });
});
