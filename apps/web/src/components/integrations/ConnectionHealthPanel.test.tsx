import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ConnectionHealthPanel, { KNOWN_CONDITIONS } from "./ConnectionHealthPanel";
import type { ConnectionIncident } from "./useConnectionHealth";
import { fetchWithAuth } from "../../stores/auth";
import { installAstroClientRouterStandIn } from "../../__tests__/astroClientRouterStandIn";

vi.mock("../../stores/auth", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  resolveApiOrigin: vi.fn(() => "https://us.2breeze.app"),
}));

const fetchMock = vi.mocked(fetchWithAuth);

function res(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

const now = Date.now();
function incident(over: Partial<ConnectionIncident> = {}): ConnectionIncident {
  return {
    id: "i1",
    sourceKind: "psa",
    orgId: null,
    condition: "sync_failed",
    severity: "permanent" as const,
    detail: "Boom <b>bold</b>",
    displayName: "ConnectWise",
    fixHref: "/integrations#psa",
    firstFailedAt: new Date(now - 7200_000).toISOString(),
    openedAt: new Date(now - 3600_000).toISOString(),
    lastObservedAt: new Date(now).toISOString(),
    resolvedAt: null,
    resolution: null,
    ...over,
  };
}

function mockBoth(open: unknown[], recent: unknown[] = [], truncated = false, recentTruncated = false) {
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).includes("status=open")) return res({ data: open, truncated });
    return res({ data: recent, truncated: recentTruncated });
  });
}

describe("ConnectionHealthPanel", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("renders open rows with a fix link and plain-text detail", async () => {
    mockBoth([incident()]);
    render(<ConnectionHealthPanel />);
    const rows = await screen.findAllByTestId("connection-health-open-row");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("ConnectWise");
    expect(rows[0].textContent).toContain("Boom <b>bold</b>");
    expect(rows[0].querySelector("b")).toBeNull();
    const link = rows[0].querySelector("a");
    expect(link?.getAttribute("href")).toBe("/integrations#psa");
    expect(fetchMock).toHaveBeenCalledWith("/connection-health/incidents?status=open");
    expect(fetchMock).toHaveBeenCalledWith("/connection-health/incidents?status=recent");
  });

  it("shows reconnect guidance instead of a Fix link when the incident has a reconnect remedy (#9594)", async () => {
    mockBoth([incident({ condition: "grant_revoked_reuse", fixHref: "/settings/connected-apps", remedy: { kind: "reconnect" } })]);
    render(<ConnectionHealthPanel />);
    const rows = await screen.findAllByTestId("connection-health-open-row");
    expect(rows[0].textContent).toMatch(/Reconnect from the client app/);
    expect(rows[0].querySelector("a")).toBeNull();
  });

  it("a same-page fix link fires hashchange under the Astro router so the Integrations tab switches", async () => {
    window.history.replaceState({}, "", "/integrations");
    mockBoth([incident({ fixHref: "/integrations#huntress" })]);
    const router = installAstroClientRouterStandIn();
    const onHashChange = vi.fn();
    window.addEventListener("hashchange", onHashChange);
    try {
      render(<ConnectionHealthPanel />);
      const rows = await screen.findAllByTestId("connection-health-open-row");
      fireEvent.click(rows[0].querySelector("a") as HTMLAnchorElement);
      expect(window.location.hash).toBe("#huntress");
      await waitFor(() => expect(onHashChange).toHaveBeenCalledTimes(1));
      // The panel claimed the click, so the router stood down.
      expect(router.intercepted).toHaveLength(0);
    } finally {
      window.removeEventListener("hashchange", onHashChange);
      router.uninstall();
      window.history.replaceState({}, "", "/");
    }
  });

  it("omits the fix link for unsafe hrefs", async () => {
    mockBoth([
      incident({ id: "a", fixHref: "//evil.example" }),
      incident({ id: "b", fixHref: "javascript:alert(1)" }),
    ]);
    render(<ConnectionHealthPanel />);
    const rows = await screen.findAllByTestId("connection-health-open-row");
    for (const r of rows) expect(r.querySelector("a")).toBeNull();
  });

  it("labels a backup destination incident (#11772) and links to where destinations are edited", async () => {
    mockBoth([incident({
      sourceKind: "backup_destination",
      condition: "destination_access_denied",
      displayName: "Backup destination Primary S3",
      fixHref: "/backup#profiles",
    })]);
    render(<ConnectionHealthPanel />);
    const row = await screen.findByTestId("connection-health-open-row");
    expect(row.textContent).toContain("Destination refused access");
    expect(row.textContent).toContain("Backup destination Primary S3");
    expect(row.querySelector("a")?.getAttribute("href")).toBe("/backup#profiles");
  });

  it("falls back to the unknown condition label", async () => {
    mockBoth([incident({ condition: "brand_new_code" })]);
    render(<ConnectionHealthPanel />);
    const row = await screen.findByTestId("connection-health-open-row");
    expect(row.textContent).not.toContain("connectionHealthPanel.");
    expect(row.textContent).not.toContain("brand_new_code");
  });

  it("shows the healthy empty state", async () => {
    mockBoth([]);
    render(<ConnectionHealthPanel />);
    expect(await screen.findByTestId("connection-health-empty")).toBeTruthy();
    expect(screen.queryByTestId("connection-health-recent-toggle")).toBeNull();
  });

  it.each([401, 403])("renders nothing on %i", async (status) => {
    fetchMock.mockResolvedValue(res({ error: "no" }, status));
    const { container } = render(<ConnectionHealthPanel />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
  });

  it("shows an error with retry that refetches", async () => {
    fetchMock.mockResolvedValue(res({}, 500));
    render(<ConnectionHealthPanel />);
    expect(await screen.findByTestId("connection-health-error")).toBeTruthy();
    mockBoth([incident()]);
    fireEvent.click(screen.getByTestId("connection-health-retry"));
    expect(await screen.findByTestId("connection-health-open-row")).toBeTruthy();
  });

  it("treats a 200 without a data array as an error, never as all healthy", async () => {
    fetchMock.mockResolvedValue(res({ success: false }));
    render(<ConnectionHealthPanel />);
    expect(await screen.findByTestId("connection-health-error")).toBeTruthy();
    expect(screen.queryByTestId("connection-health-empty")).toBeNull();
  });

  it("treats a thrown fetch as an error, not a crash", async () => {
    fetchMock.mockRejectedValue(new Error("net"));
    render(<ConnectionHealthPanel />);
    expect(await screen.findByTestId("connection-health-error")).toBeTruthy();
  });

  it("expands recently resolved rows", async () => {
    mockBoth(
      [],
      [
        incident({
          id: "r1",
          displayName: "Huntress",
          resolvedAt: new Date(now - 60_000).toISOString(),
          resolution: "recovered",
        }),
      ],
    );
    render(<ConnectionHealthPanel />);
    const toggle = await screen.findByTestId("connection-health-recent-toggle");
    expect(toggle.textContent).toContain("1");
    expect(screen.queryByTestId("connection-health-recent-row")).toBeNull();
    fireEvent.click(toggle);
    const row = await screen.findByTestId("connection-health-recent-row");
    expect(row.textContent).toContain("Huntress");
  });

  it("shows a truncation note", async () => {
    mockBoth([incident()], [], true);
    render(<ConnectionHealthPanel />);
    await screen.findByTestId("connection-health-open-row");
    expect(screen.getByTestId("connection-health-panel").textContent).toContain("500");
  });

  it("says of the recently resolved ones too that it shows only the first, in the same words", async () => {
    mockBoth([], [incident({ id: "r1", resolvedAt: new Date(now - 60_000).toISOString(), resolution: "recovered" })], false, true);
    render(<ConnectionHealthPanel />);
    // Beside the number on the closed section, which is not the whole number.
    expect(await screen.findByTestId("connection-health-recent-truncated")).toHaveTextContent("Showing the first 500");
    expect(screen.queryByTestId("connection-health-open-truncated")).toBeNull();
  });

  it("says nothing of the kind when it shows all of the recently resolved ones", async () => {
    mockBoth([incident()], [incident({ id: "r1", resolvedAt: new Date(now - 60_000).toISOString(), resolution: "recovered" })], true, false);
    render(<ConnectionHealthPanel />);
    expect(await screen.findByTestId("connection-health-open-truncated")).toHaveTextContent("Showing the first 500");
    expect(screen.queryByTestId("connection-health-recent-truncated")).toBeNull();
  });

  it("has an en translation for every known condition", () => {
    const en = JSON.parse(
      readFileSync(join(__dirname, "../../locales/en/integrations.json"), "utf8"),
    );
    for (const code of [...KNOWN_CONDITIONS, "unknown"]) {
      expect(typeof en.connectionHealthPanel.condition[code]).toBe("string");
    }
    expect(KNOWN_CONDITIONS).toHaveLength(25);
  });
});

describe("ConnectionHealthPanel — page-owned data (critique 10-20)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("reserves its space with a loading placeholder instead of rendering nothing", () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<ConnectionHealthPanel />);
    expect(screen.getByTestId("connection-health-loading")).toBeInTheDocument();
  });

  it("renders the health it is handed without fetching", () => {
    render(
      <ConnectionHealthPanel
        health={{
          state: { kind: "ready", open: { data: [incident()], truncated: false }, recent: { data: [], truncated: false } },
          retry: vi.fn(), refresh: vi.fn(),
        }}
      />,
    );
    expect(screen.getAllByTestId("connection-health-open-row")).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the organization an incident belongs to, and marks partner-wide ones", () => {
    const orgId = "11111111-1111-4111-8111-111111111111";
    render(
      <ConnectionHealthPanel
        resolveOrgName={(id) => (id === orgId ? "Contoso Ltd" : null)}
        health={{
          state: {
            kind: "ready",
            open: {
              data: [
                incident({ id: "a", orgId, displayName: "Microsoft 365" }),
                incident({ id: "b", orgId: null, displayName: "Huntress" }),
              ],
              truncated: false,
            },
            recent: { data: [], truncated: false },
          },
          retry: vi.fn(), refresh: vi.fn(),
        }}
      />,
    );
    const scopes = screen.getAllByTestId("connection-health-row-scope").map((el) => el.textContent);
    expect(scopes).toEqual(["Contoso Ltd", "Partner-wide"]);
  });

  it("says what the healthy state covers, so it is not read as 'nothing connected'", () => {
    render(
      <ConnectionHealthPanel
        health={{
          state: { kind: "ready", open: { data: [], truncated: false }, recent: { data: [], truncated: false } },
          retry: vi.fn(), refresh: vi.fn(),
        }}
      />,
    );
    expect(screen.getByTestId("connection-health-empty-detail")).toHaveTextContent(
      /checks automatically and that your access includes/i,
    );
    expect(screen.getByText("No problems in the connections you can see")).toBeInTheDocument();
    expect(screen.queryByText(/all connections are healthy/i)).toBeNull();
  });
});
