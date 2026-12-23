import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn() }));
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
  route();
});

describe("EdrUnlinkedEndpoints", () => {
  it("queries the unlinked state for the connection and renders rows", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
    expect(await screen.findByTestId("edr-endpoint-row-ep-1")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/edr/endpoints?connectionId=conn-1&state=unlinked");
  });

  it("shows a missing last-seen time as unknown, never as \"Never\" (#12821)", async () => {
    // A null last-seen means the provider gave no usable time (for GravityZone, also when the
    // account timezone could not be read), not that the endpoint was never seen.
    route([{ ...endpoint, lastSeenAt: null }]);
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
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
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
    const stale = await screen.findByTestId("edr-endpoint-health-ep-stale");
    expect(stale).toHaveTextContent("Not recently verified");
    expect(stale).not.toHaveTextContent("Healthy");
    expect(screen.getByTestId("edr-endpoint-state-as-of-ep-stale")).toHaveTextContent(/^as of 3 days ago$/);
    expect(screen.getByTestId("edr-endpoint-health-ep-fresh")).toHaveTextContent(/^Healthy/);
    expect(screen.getByTestId("edr-endpoint-state-as-of-ep-fresh")).toHaveTextContent(/^as of 1 hour ago$/);
  });

  it("switches to the ambiguous filter", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
    await screen.findByTestId("edr-endpoint-row-ep-1");
    fireEvent.change(screen.getByTestId("edr-endpoints-state"), { target: { value: "ambiguous" } });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/edr/endpoints?connectionId=conn-1&state=ambiguous"),
    );
  });

  it("finds a device beyond the first page by searching on the server, and links it", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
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
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
    await screen.findByTestId("edr-endpoint-row-ep-1");
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/devices"))).toBe(false);
  });

  it("keeps the dialog open when the server refuses the link", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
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

  it("renders a read-only list without link controls when canManage is false", async () => {
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage={false} />);
    await screen.findByTestId("edr-endpoint-row-ep-1");
    expect(screen.queryByTestId("edr-endpoint-link-ep-1")).toBeNull();
  });

  it("shows an error banner, not the empty state, when the load fails", async () => {
    fetchMock.mockResolvedValue(res({ error: "x" }, false, 500));
    render(<EdrUnlinkedEndpoints connectionId="conn-1" canManage />);
    expect(await screen.findByTestId("edr-endpoints-error")).toBeInTheDocument();
    expect(screen.queryByTestId("edr-endpoints-empty")).toBeNull();
  });
});
