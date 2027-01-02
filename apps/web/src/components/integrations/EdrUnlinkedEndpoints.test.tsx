import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const session = vi.hoisted(() => ({ grants: [] as string[], org: true }));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => session.grants.includes(`${resource}:${action}`) }),
}));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

import EdrUnlinkedEndpoints from "./EdrUnlinkedEndpoints";
import { fetchWithAuth } from "../../stores/auth";

const fetchMock = vi.mocked(fetchWithAuth);
const res = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: "x", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const endpoint = {
  id: "ep-1", orgId: "org-1", connectionId: "conn-1", tenantId: "ten-1", tenantName: "Acme North",
  provider: "bitdefender", vendorEndpointId: "ve1", hostname: "ws-01", osName: "Windows 11",
  health: "healthy", lastSeenAt: "2026-09-15T11:50:00.000Z", breezeDeviceId: null,
};

const device = { id: "dev-450", hostname: "ZZ-450", displayName: null, osType: "windows", status: "online", siteId: "s1", orgId: "org-1" };
/** The server's search: the device is far behind the first page, so only a search finds it. */
function deviceOptions(url: string) {
  const params = new URL(url, "http://x").searchParams;
  const found = params.get("search") === "ZZ-450" || params.get("includeIds") === "dev-450";
  const data = found ? [device] : [{ ...device, id: "dev-1", hostname: "WS-01" }];
  return res({ data, page: { nextCursor: found ? null : "c", hasMore: !found, total: found ? 1 : 450 } });
}

function route(endpoints: unknown[] = [endpoint]) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init as RequestInit | undefined)?.method ?? "GET";
    if (url.startsWith("/edr/endpoints?")) return res({ data: endpoints });
    if (url.startsWith("/devices/options?")) return deviceOptions(url);
    if (method === "PUT") return res({ data: {} });
    return res({});
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  session.grants = ["devices:read", "devices:write"];
  route();
});

describe("EdrUnlinkedEndpoints", () => {
  it("queries the unlinked state for the connection and renders rows", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    expect(await screen.findByTestId("edr-endpoint-row-ep-1")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/edr/endpoints?connectionId=conn-1&state=unlinked");
  });

  it("shows a missing last-seen time as unknown, never as \"Never\" (#12821)", async () => {
    // A null last-seen means the provider gave no usable time (for GravityZone, also when the
    // account timezone could not be read), not that the endpoint was never seen.
    route([{ ...endpoint, lastSeenAt: null }]);
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    const cell = await screen.findByTestId("edr-endpoint-last-seen-ep-1");
    expect(cell).toHaveTextContent("Unknown");
    expect(cell).not.toHaveTextContent("Never");
  });

  // #12825: past the freshness bound, health is shown as not verified, never as healthy.
  it("#12825: health past the freshness bound shows as not verified, with the relative time it was read", async () => {
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    route([
      { ...endpoint, id: "ep-stale", stateStale: true, vendorDetailSyncedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() },
      { ...endpoint, id: "ep-fresh", stateStale: false, vendorDetailSyncedAt: hourAgo },
    ]);
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    const stale = await screen.findByTestId("edr-endpoint-health-ep-stale");
    expect(stale).toHaveTextContent("Not recently verified");
    expect(stale).not.toHaveTextContent("Healthy");
    expect(screen.getByTestId("edr-endpoint-state-as-of-ep-stale")).toHaveTextContent(/^as of 3 days ago$/);
    expect(screen.getByTestId("edr-endpoint-health-ep-fresh")).toHaveTextContent(/^Healthy/);
    expect(screen.getByTestId("edr-endpoint-state-as-of-ep-fresh")).toHaveTextContent(/^as of 1 hour ago$/);
  });

  const shown = () => screen.getAllByTestId(/^edr-endpoint-row-/).map((row) => row.getAttribute("data-testid")!.replace("edr-endpoint-row-", ""));

  it("sorts by every column that has an order", async () => {
    route([
      { ...endpoint, id: "b", hostname: "b-01", tenantName: "North", osName: "Windows 11", health: "healthy", lastSeenAt: "2026-09-15T11:50:00.000Z" },
      { ...endpoint, id: "a", hostname: "a-01", tenantName: "South", osName: "Ubuntu", health: "degraded", lastSeenAt: null },
      { ...endpoint, id: "c", hostname: "c-01", tenantName: "East", osName: "macOS", health: "healthy", stateStale: true, lastSeenAt: "2026-09-14T11:50:00.000Z" },
    ]);
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Sort by Hostname" }));
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.click(screen.getByTestId("edr-endpoints-conn-1-sort-tenant"));
    expect(shown()).toEqual(["c", "b", "a"]);
    fireEvent.click(screen.getByTestId("edr-endpoints-conn-1-sort-os"));
    expect(shown()).toEqual(["c", "a", "b"]);
    fireEvent.click(screen.getByTestId("edr-endpoints-conn-1-sort-seen"));
    expect(shown()).toEqual(["c", "b", "a"]);
    // By the word in the column: Degraded, Healthy, Not recently verified.
    fireEvent.click(screen.getByTestId("edr-endpoints-conn-1-sort-health"));
    expect(shown()).toEqual(["a", "b", "c"]);
  });

  it("has pages, and another filter starts on the first one", async () => {
    route(Array.from({ length: 60 }, (_, i) => ({ ...endpoint, id: `e${i}` })));
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    fireEvent.click(await screen.findByTestId("edr-endpoints-conn-1-pager-next"));
    expect(shown()).toHaveLength(10);
    fireEvent.change(screen.getByTestId("edr-endpoints-state"), { target: { value: "ambiguous" } });
    expect(await screen.findByTestId("edr-endpoint-row-e0")).toBeInTheDocument();
    expect(shown()).toHaveLength(50);
  });

  it("a late answer for the former filter does not replace the present one", async () => {
    const answers: Record<string, (rows: unknown[]) => void> = {};
    fetchMock.mockImplementation((input) => new Promise((resolve) => {
      answers[new URL(String(input), "http://x").searchParams.get("state")!] = (rows) => resolve(res({ data: rows }));
    }));
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    fireEvent.change(screen.getByTestId("edr-endpoints-state"), { target: { value: "ambiguous" } });
    await act(async () => answers.ambiguous!([{ ...endpoint, id: "now" }]));
    await act(async () => answers.unlinked!([{ ...endpoint, id: "late" }]));
    expect(shown()).toEqual(["now"]);
  });

  it("offers no Link device without devices:write", async () => {
    session.grants = ["devices:read"];
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    await screen.findByTestId("edr-endpoint-row-ep-1");
    expect(screen.queryByTestId("edr-endpoint-link-ep-1")).toBeNull();
  });

  it("switches to the ambiguous filter", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    await screen.findByTestId("edr-endpoint-row-ep-1");
    fireEvent.change(screen.getByTestId("edr-endpoints-state"), { target: { value: "ambiguous" } });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/edr/endpoints?connectionId=conn-1&state=ambiguous"),
    );
  });

  it("finds a device beyond the first page by searching on the server, and links it", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    fireEvent.click(await screen.findByTestId("edr-endpoint-link-ep-1"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Link ws-01 to a device");
    await screen.findByRole("radio", { name: /WS-01/ });
    expect(screen.getByTestId("edr-endpoint-link-confirm")).toBeDisabled();

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "ZZ-450" } });
    fireEvent.click(await screen.findByRole("radio", { name: /ZZ-450/ }));
    const reads = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/devices/options?"));
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.every((url) => url.includes("orgId=org-1"))).toBe(true);

    await waitFor(() => expect(screen.getByTestId("edr-endpoint-link-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("edr-endpoint-link-confirm"));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/edr/endpoints/ep-1/link",
        expect.objectContaining({ method: "PUT", body: JSON.stringify({ deviceId: "dev-450" }) }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("reads no devices until somebody links an endpoint", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    await screen.findByTestId("edr-endpoint-row-ep-1");
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/devices"))).toBe(false);
  });

  it("keeps the dialog open when the server refuses the link", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    fireEvent.click(await screen.findByTestId("edr-endpoint-link-ep-1"));
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "ZZ-450" } });
    fireEvent.click(await screen.findByRole("radio", { name: /ZZ-450/ }));
    await waitFor(() => expect(screen.getByTestId("edr-endpoint-link-confirm")).toBeEnabled());
    fetchMock.mockImplementation(async (input) =>
      String(input).startsWith("/devices/options?") ? deviceOptions(String(input)) : res({ error: "already linked" }, false, 409));
    fireEvent.click(screen.getByTestId("edr-endpoint-link-confirm"));
    await waitFor(() => expect(screen.getByTestId("edr-endpoint-link-confirm")).toBeEnabled());
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("the question stays open while it saves, and the reload after it asks for the filter on screen", async () => {
    let saved: (value: Response) => void = () => {};
    const rows: Record<string, unknown[]> = {
      unlinked: [endpoint],
      ambiguous: [{ ...endpoint, id: "ep-2", hostname: "ws-02" }],
    };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/devices/options?")) return deviceOptions(url);
      if ((init as RequestInit | undefined)?.method === "PUT") return new Promise<Response>((resolve) => { saved = resolve; });
      return res({ data: rows[new URL(url, "http://x").searchParams.get("state")!] });
    });
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    fireEvent.click(await screen.findByTestId("edr-endpoint-link-ep-1"));
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "ZZ-450" } });
    fireEvent.click(await screen.findByRole("radio", { name: /ZZ-450/ }));
    await waitFor(() => expect(screen.getByTestId("edr-endpoint-link-confirm")).toBeEnabled());
    fireEvent.click(screen.getByTestId("edr-endpoint-link-confirm"));

    // Read before the question is tried, so that a red run names which of the two it is.
    fireEvent.change(screen.getByTestId("edr-endpoints-state"), { target: { value: "ambiguous" } });
    await screen.findByTestId("edr-endpoint-row-ep-2");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const wasOff = (cancel as HTMLButtonElement).disabled;
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const stayed = screen.queryByRole("dialog") !== null;
    await act(async () => { saved(res({ data: {} })); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const reads = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/edr/endpoints?"));
    expect.soft(reads.map((url) => url.split("state=")[1])).toEqual(["unlinked", "ambiguous", "ambiguous"]);
    expect.soft(screen.queryByTestId("edr-endpoint-row-ep-2")).not.toBeNull();
    expect.soft({ wasOff, stayed }).toEqual({ wasOff: true, stayed: true });
  });

  it("shows an error banner, not the empty state, when the load fails", async () => {
    fetchMock.mockResolvedValue(res({ error: "x" }, false, 500));
    render(<EdrUnlinkedEndpoints connectionId="conn-1" />);
    expect(await screen.findByTestId("edr-endpoints-error")).toBeInTheDocument();
    expect(screen.queryByTestId("edr-endpoints-empty")).toBeNull();
  });
});
