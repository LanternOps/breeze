import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import M365ActionsStaleManifestTable from "./M365ActionsStaleManifestTable";
import { fetchWithAuth } from "../../stores/auth";

const state = vi.hoisted(() => ({
  applyOrgSwitch: vi.fn(async () => undefined),
  currentOrgId: null as string | null,
  toasts: [] as unknown[],
}));

vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
}));

vi.mock("../../stores/orgStore", () => ({
  useOrgStore: vi.fn((selector: (value: { currentOrgId: string | null }) => unknown) =>
    selector({ currentOrgId: state.currentOrgId }),
  ),
}));

vi.mock("../../lib/orgSwitch", () => ({ applyOrgSwitch: state.applyOrgSwitch }));

vi.mock("../shared/Toast", () => ({
  showToast: vi.fn((toast: unknown) => { state.toasts.push(toast); }),
}));

vi.mock("@/lib/dateTimeFormat", () => ({
  formatDateTime: vi.fn((value: string) => `formatted ${value}`),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const TENANT_A = "33333333-3333-4333-8333-333333333333";

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    orgId: ORG_A,
    orgName: "Acme Corp",
    displayName: "Acme Tenant",
    tenantId: TENANT_A,
    manifestVersion: 2,
    currentManifestVersion: 3,
    status: "active",
    lastVerifiedAt: "2026-07-14T18:01:00.000Z",
    ...overrides,
  };
}

function response(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    json: vi.fn().mockResolvedValue(payload),
    text: vi.fn().mockResolvedValue(JSON.stringify(payload)),
    headers: new Headers({ "content-type": "application/json" }),
  } as unknown as Response;
}

describe("M365ActionsStaleManifestTable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.toasts = [];
    state.currentOrgId = null;
    window.history.replaceState({}, "", "/integrations#m365");
  });

  it("fetches the partner stale-manifest endpoint with no query string", async () => {
    fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections: [row()] }));

    render(<M365ActionsStaleManifestTable />);

    await screen.findByTestId("m365-stale-manifest-table");
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      "/m365/customer-graph-actions/connections/stale-manifest",
      { skipOrgIdInjection: true },
    );
  });

  it("shows the loading skeleton and then the table", async () => {
    let resolve!: (value: Response) => void;
    fetchWithAuthMock.mockReturnValue(new Promise<Response>((r) => { resolve = r; }));

    render(<M365ActionsStaleManifestTable />);

    expect(screen.getByTestId("m365-stale-manifest-loading")).toBeInTheDocument();
    resolve(response({ currentManifestVersion: 3, connections: [row()] }));
    expect(await screen.findByTestId("m365-stale-manifest-table")).toBeInTheDocument();
    expect(screen.queryByTestId("m365-stale-manifest-loading")).not.toBeInTheDocument();
  });

  it("renders one row per connection with org, tenant and manifest version", async () => {
    fetchWithAuthMock.mockResolvedValue(response({
      currentManifestVersion: 3,
      connections: [
        row(),
        row({ id: "55555555-5555-4555-8555-555555555555", orgId: ORG_B, orgName: "Beta LLC", displayName: null, tenantId: null, lastVerifiedAt: null }),
      ],
    }));

    render(<M365ActionsStaleManifestTable />);

    const rows = await screen.findAllByTestId("m365-stale-connection-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Acme Corp");
    expect(rows[0]).toHaveTextContent("Acme Tenant");
    expect(rows[0]).toHaveTextContent("Manifest version 2");
    expect(rows[0]).toHaveTextContent("formatted 2026-07-14T18:01:00.000Z");
    expect(rows[1]).toHaveTextContent("Beta LLC");
    expect(screen.getByRole("heading", { name: "Organizations needing Microsoft 365 re-consent" })).toBeInTheDocument();
  });

  it("says that there can be more and offers no order when the server stopped at 500", async () => {
    const connections = Array.from({ length: 500 }, (_, i) => row({ id: `55555555-5555-4555-8555-${String(i).padStart(12, "0")}` }));
    fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections }));
    const { unmount } = render(<M365ActionsStaleManifestTable />);
    expect(await screen.findByTestId("m365-stale-cut")).toHaveTextContent("Only the first 500 connections are listed. There can be more.");
    expect(screen.queryByRole("button", { name: /^Sort by/ })).toBeNull();
    expect(screen.getAllByTestId("m365-stale-connection-row")).toHaveLength(500);
    unmount();

    fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections: connections.slice(1) }));
    render(<M365ActionsStaleManifestTable />);
    expect(await screen.findAllByRole("button", { name: /^Sort by/ })).toHaveLength(4);
    expect(screen.queryByTestId("m365-stale-cut")).toBeNull();
  });

  it("renders nothing at all when nothing is stale", async () => {
    fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections: [] }));

    const { container } = render(<M365ActionsStaleManifestTable />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("m365-stale-manifest-loading")).not.toBeInTheDocument());
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing and shows no toast on a 403 (organization-scoped session)", async () => {
    fetchWithAuthMock.mockResolvedValue(response({ error: "This view is available to partner-scoped sessions." }, 403));

    const { container } = render(<M365ActionsStaleManifestTable />);

    await waitFor(() => expect(screen.queryByTestId("m365-stale-manifest-loading")).not.toBeInTheDocument());
    expect(container).toBeEmptyDOMElement();
    expect(state.toasts).toHaveLength(0);
  });

  it("renders an alert region on a 500", async () => {
    fetchWithAuthMock.mockResolvedValue(response({ error: "boom" }, 500));

    render(<M365ActionsStaleManifestTable />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The re-consent list could not be loaded.");
    expect(screen.queryByTestId("m365-stale-manifest-table")).not.toBeInTheDocument();
  });

  it("treats a malformed body as a load failure instead of trusting it", async () => {
    fetchWithAuthMock.mockResolvedValue(response({
      currentManifestVersion: 3,
      connections: [{ ...row(), observedGrants: [] }],
    }));

    render(<M365ActionsStaleManifestTable />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByTestId("m365-stale-connection-row")).not.toBeInTheDocument();
  });

  it("selecting a row switches the organization the normal way, which loads the cards again", async () => {
    fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections: [row()] }));

    render(<M365ActionsStaleManifestTable />);
    fireEvent.click(await screen.findByTestId("m365-stale-connection-row"));

    expect(state.applyOrgSwitch).toHaveBeenCalledTimes(1);
    expect(state.applyOrgSwitch).toHaveBeenCalledWith(ORG_A, expect.stringContaining("Acme Corp"));
    // The hash names the tab, which the switch keeps.
    expect(window.location.hash).toBe("#m365");
  });

  it("marks the row of the organization in view", async () => {
    state.currentOrgId = ORG_A;
    fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections: [row()] }));
    render(<M365ActionsStaleManifestTable />);
    expect(await screen.findByTestId("m365-stale-connection-row")).toHaveAttribute("aria-current", "true");
  });

  describe("sorting and pages", () => {
    const names = () => screen.getAllByTestId("m365-stale-connection-row").map((tr) => tr.querySelector("td")!.textContent);
    const guid = (i: number) => `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`;

    it("sorts by every column without switching the organization", async () => {
      fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections: [
        row({ id: guid(1), orgName: "Bravo", displayName: "T3", manifestVersion: 1, lastVerifiedAt: null }),
        row({ id: guid(2), orgName: "Alpha", displayName: "T2", manifestVersion: 2, lastVerifiedAt: "2026-07-15T18:01:00.000Z" }),
        row({ id: guid(3), orgName: "Charlie", displayName: "T1", manifestVersion: 0, lastVerifiedAt: "2026-07-14T18:01:00.000Z" }),
      ] }));
      render(<M365ActionsStaleManifestTable />);
      fireEvent.click(await screen.findByRole("button", { name: "Sort by Organization" }));
      expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);
      fireEvent.click(screen.getByTestId("m365-stale-sort-tenant"));
      expect(names()).toEqual(["Charlie", "Alpha", "Bravo"]);
      fireEvent.click(screen.getByTestId("m365-stale-sort-version"));
      expect(names()).toEqual(["Charlie", "Bravo", "Alpha"]);
      fireEvent.click(screen.getByTestId("m365-stale-sort-verified"));
      expect(names()).toEqual(["Charlie", "Alpha", "Bravo"]);
      expect(state.applyOrgSwitch).not.toHaveBeenCalled();
    });

    it("has pages", async () => {
      fetchWithAuthMock.mockResolvedValue(response({ currentManifestVersion: 3, connections: Array.from({ length: 60 }, (_, i) => row({ id: guid(i) })) }));
      render(<M365ActionsStaleManifestTable />);
      await screen.findByTestId("m365-stale-manifest-table");
      expect(names()).toHaveLength(50);
      fireEvent.click(screen.getByTestId("m365-stale-pager-next"));
      expect(names()).toHaveLength(10);
    });
  });
});
