import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import BackupProviderCustomerMapping, { type BackupProviderCustomer } from "./BackupProviderCustomerMapping";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";

const session = vi.hoisted(() => ({ grants: ["organizations:read", "organizations:write"], partnerWide: true as boolean | undefined, org: true }));
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { canManagePartnerWide: session.partnerWide } }),
}));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => session.grants.includes(`${resource}:${action}`) }),
}));
vi.mock("@/hooks/useOpensRecords", () => ({ useOpensRecords: () => ({ org: session.org, site: true }) }));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: (selector: (s: { organizations: Array<{ id: string; name: string }> }) => unknown) =>
    selector({ organizations: [{ id: "org-1", name: "Acme" }, { id: "org-2", name: "Globex" }] }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);
const res = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, statusText: "OK", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const customer = (o: Partial<BackupProviderCustomer> = {}): BackupProviderCustomer => ({
  id: "cust-1", vendorCustomerId: "9001", vendorCustomerName: "Acme North", vendorLevel: "EndCustomer",
  vendorExternalCode: null, orgId: null, mappingSource: null, deviceCount: 12,
  lastSeenAt: "2026-09-15T11:50:00.000Z", countState: "ready", ...o,
});

const onChanged = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  session.grants = ["organizations:read", "organizations:write"];
  session.partnerWide = true;
  session.org = true;
  fetchMock.mockResolvedValue(res({ success: true }));
});

describe("BackupProviderCustomerMapping", () => {
  const shown = () => screen.getAllByTestId(/^backup-mapping-row-/).map((row) => row.getAttribute("data-testid")!.replace("backup-mapping-row-", ""));

  it("sorts by every column that has an order; a count that is not current stands last", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" onChanged={onChanged} customers={[
      customer({ id: "b", vendorCustomerName: "Bravo", vendorLevel: "Reseller", deviceCount: 2, orgId: "org-2", mappingSource: "manual" }),
      customer({ id: "a", vendorCustomerName: "Alpha", vendorLevel: "EndCustomer", deviceCount: 10, mappingSource: "manual_unmapped" }),
      customer({ id: "c", vendorCustomerName: "Charlie", vendorLevel: "Site", deviceCount: 1, countState: "pending_sync", orgId: "org-1", mappingSource: "manual" }),
    ]} />);
    fireEvent.click(screen.getByTestId("backup-customers-conn-1-sort-customer"));
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.click(screen.getByTestId("backup-customers-conn-1-sort-level"));
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.click(screen.getByTestId("backup-mapping-count-heading"));
    expect(shown()).toEqual(["b", "a", "c"]);
    fireEvent.click(screen.getByRole("button", { name: "Sort by Organization" }));
    expect(shown()).toEqual(["c", "b", "a"]);
    fireEvent.click(screen.getByTestId("backup-customers-conn-1-sort-status"));
    expect(shown().at(-1)).toBe("a");
  });

  it("has pages; the question for a mapped account stays over a change of page", async () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" onChanged={onChanged}
      customers={Array.from({ length: 60 }, (_, i) => customer({ id: `c${i}`, vendorCustomerName: `Customer ${i}`, orgId: "org-1", mappingSource: "manual" }))} />);
    expect(shown()).toHaveLength(50);
    fireEvent.change(screen.getByTestId("backup-mapping-select-c3"), { target: { value: "org-2" } });
    fireEvent.click(screen.getByTestId("backup-customers-conn-1-pager-next"));
    expect(shown()).toHaveLength(10);
    expect(await screen.findByRole("dialog")).toHaveTextContent("Customer 3");
    fireEvent.click(screen.getByTestId("backup-remap-confirm"));
    await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/backup/providers/customers/c3/mapping"));
  });

  it("each select says whose organization it sets", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer()]} onChanged={onChanged} />);
    expect(screen.getByRole("combobox", { name: "Organization: Acme North" })).toBeInTheDocument();
  });

  it("PUTs the chosen org for an unmapped customer", async () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer()]} onChanged={onChanged} />);
    fireEvent.change(screen.getByTestId("backup-mapping-select-cust-1"), { target: { value: "org-2" } });

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe("/backup/providers/customers/cust-1/mapping");
    expect((init as RequestInit).method).toBe("PUT");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ orgId: "org-2" });
  });

  it("sends orgId:null for the explicit Unmapped (kept) choice", async () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ orgId: "org-1", mappingSource: "manual" })]} onChanged={onChanged} />);
    fireEvent.change(screen.getByTestId("backup-mapping-select-cust-1"), { target: { value: "__unmapped__" } });
    fireEvent.click(await screen.findByTestId("backup-remap-confirm"));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls.at(-1)![1] as RequestInit).body as string)).toEqual({ orgId: null });
  });

  it("asks before moving a mapped account, names both organizations and what is deleted, and Cancel changes nothing", async () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ orgId: "org-1", mappingSource: "manual", deviceCount: 12 })]} onChanged={onChanged} />);
    const select = screen.getByTestId("backup-mapping-select-cust-1");
    fireEvent.change(select, { target: { value: "org-2" } });
    const dialog = await screen.findByRole("dialog");
    for (const text of ["Acme North", "Acme", "Globex", "12", "history"]) expect(dialog).toHaveTextContent(text);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(select).toHaveValue("org-1");

    fireEvent.change(select, { target: { value: "org-2" } });
    fireEvent.click(await screen.findByTestId("backup-remap-confirm"));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls.at(-1)![1] as RequestInit).body as string)).toEqual({ orgId: "org-2" });
  });

  it("says the devices stay away when the account becomes unmapped", async () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ orgId: "org-1", mappingSource: "manual", deviceCount: 12 })]} onChanged={onChanged} />);
    fireEvent.change(screen.getByTestId("backup-mapping-select-cust-1"), { target: { value: "__unmapped__" } });
    const dialog = await screen.findByRole("dialog");
    for (const text of ["12", "history", "until you choose an organization"]) expect(dialog).toHaveTextContent(text);
    expect(dialog).not.toHaveTextContent("The next sync brings");
  });

  it("does nothing when the inert placeholder is re-selected", async () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer()]} onChanged={onChanged} />);
    fireEvent.change(screen.getByTestId("backup-mapping-select-cust-1"), { target: { value: "" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("toasts and does not call onChanged when the mapping PUT fails", async () => {
    fetchMock.mockResolvedValue(res({ error: "org not found" }, false));
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer()]} onChanged={onChanged} />);
    fireEvent.change(screen.getByTestId("backup-mapping-select-cust-1"), { target: { value: "org-2" } });

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each([["auto_name"], ["auto_external_code"]])("shows the Auto badge for %s mappings", (mappingSource) => {
    render(
      <BackupProviderCustomerMapping
        connectionId="conn-1"
        customers={[customer({ orgId: "org-1", mappingSource: mappingSource as BackupProviderCustomer["mappingSource"] })]}
        onChanged={onChanged}
      />,
    );
    expect(screen.getByTestId("backup-mapping-auto-cust-1")).toBeInTheDocument();
  });

  it("does not show the Auto badge for a manual mapping", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ orgId: "org-1", mappingSource: "manual" })]} onChanged={onChanged} />);
    expect(screen.queryByTestId("backup-mapping-auto-cust-1")).toBeNull();
  });

  it("tells an account nobody decided on apart from one that was kept unmapped on purpose", () => {
    render(
      <BackupProviderCustomerMapping
        connectionId="conn-1"
        customers={[customer(), customer({ id: "cust-2", mappingSource: "manual_unmapped" })]}
        onChanged={onChanged}
      />,
    );
    expect(screen.getByTestId("backup-mapping-status-cust-1")).toHaveTextContent("Not decided yet");
    expect(screen.getByTestId("backup-mapping-status-cust-2")).toHaveTextContent("Unmapped (kept)");
  });

  it("selects Unmapped (kept) for a manual_unmapped customer, not the placeholder", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ mappingSource: "manual_unmapped" })]} onChanged={onChanged} />);
    expect((screen.getByTestId("backup-mapping-select-cust-1") as HTMLSelectElement).value).toBe("__unmapped__");
  });

  it("counts the devices of the customers without an organization, as the route's own summary does", () => {
    // A row of GET /backup/providers/connections/:id/customers holds `deviceCount`, whatever its organization is.
    render(
      <BackupProviderCustomerMapping
        connectionId="conn-1"
        customers={[
          customer({ id: "cust-1", deviceCount: 12 }),
          customer({ id: "cust-2", deviceCount: 6, mappingSource: "manual_unmapped" }),
          customer({ id: "cust-3", deviceCount: 40, orgId: "org-1", mappingSource: "manual" }),
        ]}
        onChanged={onChanged}
      />,
    );
    expect(screen.getByTestId("backup-mapping-summary")).toHaveTextContent(/\b2\b.*\b18\b/);
  });

  describe("who may not decide", () => {
    const match = { status: "match", orgId: "org-2", orgName: "Globex", matchKey: "globex" } as unknown as BackupProviderCustomer["suggestion"];
    const rows = [
      customer({ id: "a", orgId: "org-1", orgName: "Acme", mappingSource: "auto_name" }),
      customer({ id: "b", mappingSource: "manual_unmapped" }),
      customer({ id: "c", suggestion: match }),
    ];
    const readOnly = () => {
      expect(screen.queryAllByRole("combobox")).toHaveLength(0);
      expect(screen.queryByTestId("backup-mapping-suggestion-c")).toBeNull();
      expect(screen.queryByTestId("backup-mapping-review-suggestions")).toBeNull();
      expect(screen.getByTestId("backup-mapping-status-b")).toHaveTextContent("Unmapped (kept)");
      expect(screen.getByTestId("backup-mapping-status-c")).toHaveTextContent("Not decided yet");
      expect(screen.getByTestId("backup-mapping-auto-a")).toBeInTheDocument();
    };

    it("without organizations:write the organization is a link, and nothing can be chosen or accepted", () => {
      session.grants = ["organizations:read"];
      render(<BackupProviderCustomerMapping connectionId="conn-1" customers={rows} onChanged={onChanged} />);
      readOnly();
      expect(within(screen.getByTestId("backup-mapping-row-a")).getByRole("link", { name: "Acme" })).toHaveAttribute("href", "/organizations/org-1");
    });

    it("without partner-wide management too; the name is text for who may not open it", () => {
      session.partnerWide = false;
      session.org = false;
      render(<BackupProviderCustomerMapping connectionId="conn-1" customers={rows} onChanged={onChanged} />);
      readOnly();
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByTestId("backup-mapping-row-a")).toHaveTextContent("Acme");
    });

    it("a session that does not say about the partner keeps the choice", () => {
      session.partnerWide = undefined;
      render(<BackupProviderCustomerMapping connectionId="conn-1" customers={rows} onChanged={onChanged} />);
      expect(screen.getAllByRole("combobox")).toHaveLength(3);
    });
  });

  it("renders an empty state when nothing has been discovered", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[]} onChanged={onChanged} />);
    expect(screen.getByTestId("backup-mapping-empty")).toBeInTheDocument();
  });

  it("shows the device count per row", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer()]} onChanged={onChanged} />);
    const row = screen.getByTestId("backup-mapping-row-cust-1");
    expect(within(row).getByTestId("backup-mapping-devices-cust-1").textContent).toContain("12");
  });
});

it("shows a real zero as 0 when the count is current", () => {
  render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ deviceCount: 0 })]} onChanged={onChanged} />);
  expect(screen.getByTestId("backup-mapping-devices-cust-1").textContent).toBe("0");
});

it("says a remapped customer is waiting for the next sync instead of showing 0", () => {
  render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ deviceCount: 0, countState: "pending_sync" })]} onChanged={onChanged} />);
  expect(screen.getByTestId("backup-mapping-devices-cust-1").textContent).toBe("Waiting for next sync");
});

it("says a customer skipped by the last sync failed instead of showing a stale count", () => {
  render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ deviceCount: 0, countState: "last_sync_failed" })]} onChanged={onChanged} />);
  expect(screen.getByTestId("backup-mapping-devices-cust-1").textContent).toBe("Last sync failed");
});

it("shows the count when an older API sends no countState", () => {
  render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ deviceCount: 5, countState: undefined })]} onChanged={onChanged} />);
  expect(screen.getByTestId("backup-mapping-devices-cust-1").textContent).toBe("5");
});

describe("BackupProviderCustomerMapping name-match suggestions (#12933)", () => {
  const ACCEPT_URL = "/backup/providers/connections/conn-1/customers/accept-suggestions";
  const match = { status: "match" as const, orgId: "org-1", orgName: "Acme", tier: "normalized" as const, matchKey: "acme" };
  const ambiguous = {
    status: "ambiguous" as const,
    candidates: [{ orgId: "org-2", orgName: "Globex" }],
    tier: "normalized" as const,
    matchKey: "globex",
  };

  it("shows the suggested org with an Accept button that sends only the ids", async () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ suggestion: match })]} onChanged={onChanged} />);
    expect(screen.getByTestId("backup-mapping-suggestion-cust-1")).toHaveTextContent("Acme");

    fireEvent.click(screen.getByTestId("backup-mapping-suggestion-cust-1-accept"));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe(ACCEPT_URL);
    expect((init as RequestInit).method).toBe("POST");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ items: [{ customerId: "cust-1", orgId: "org-1" }] });
  });

  it("offers no Accept for an ambiguous match and narrows the dropdown to its candidates", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ suggestion: ambiguous })]} onChanged={onChanged} />);
    expect(screen.getByTestId("backup-mapping-suggestion-cust-1")).toBeInTheDocument();
    expect(screen.queryByTestId("backup-mapping-suggestion-cust-1-accept")).toBeNull();
    const options = [...(screen.getByTestId("backup-mapping-select-cust-1") as HTMLSelectElement).options].map((o) => o.value);
    expect(options).toContain("org-2");
    expect(options).not.toContain("org-1");
  });

  it("shows no suggestion on a mapped row", () => {
    render(
      <BackupProviderCustomerMapping
        connectionId="conn-1"
        customers={[customer({ orgId: "org-2", mappingSource: "manual", suggestion: match })]}
        onChanged={onChanged}
      />,
    );
    expect(screen.queryByTestId("backup-mapping-suggestion-cust-1")).toBeNull();
  });

  it("reviews and accepts every suggested match in one request", async () => {
    render(
      <BackupProviderCustomerMapping
        connectionId="conn-1"
        customers={[
          customer({ id: "cust-1", suggestion: match }),
          customer({ id: "cust-2", vendorCustomerName: "Globex", suggestion: ambiguous }),
          customer({ id: "cust-3", vendorCustomerName: "Initech", suggestion: { ...match, orgId: "org-3", orgName: "Initech" } }),
        ]}
        onChanged={onChanged}
      />,
    );
    fireEvent.click(screen.getByTestId("backup-mapping-review-suggestions"));
    expect(screen.getByTestId("backup-mapping-review-blocked-cust-2")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("backup-mapping-review-confirm"));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe(ACCEPT_URL);
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      items: [
        { customerId: "cust-1", orgId: "org-1" },
        { customerId: "cust-3", orgId: "org-3" },
      ],
    });
  });

  it("cannot submit an empty batch when the list reloads under an open review", () => {
    const { rerender } = render(
      <BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ suggestion: match })]} onChanged={onChanged} />,
    );
    fireEvent.click(screen.getByTestId("backup-mapping-review-suggestions"));
    rerender(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ suggestion: null })]} onChanged={onChanged} />);
    expect(screen.getByTestId("backup-mapping-review-confirm")).toBeDisabled();
  });

  it("hides the review button when nothing is suggested", () => {
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ suggestion: ambiguous })]} onChanged={onChanged} />);
    expect(screen.queryByTestId("backup-mapping-review-suggestions")).toBeNull();
  });

  it.each([
    [409, "NOT_SUGGESTED"],
    [409, "ALREADY_MAPPED"],
    [404, "NOT_FOUND"],
  ])("reloads with a warning, not an error, on %s %s", async (status, code) => {
    fetchMock.mockResolvedValue({
      ok: false, status, statusText: "Conflict",
      json: vi.fn().mockResolvedValue({ error: "changed", code, customerIds: ["cust-1"] }),
    } as unknown as Response);
    render(<BackupProviderCustomerMapping connectionId="conn-1" customers={[customer({ suggestion: match })]} onChanged={onChanged} />);
    fireEvent.click(screen.getByTestId("backup-mapping-suggestion-cust-1-accept"));

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });
});

it.each([["dropsuite", "Workload types", "workloads"], ["cove", "Devices", "devices"]])("uses %s inventory wording", (provider, heading, noun) => {
  render(<BackupProviderCustomerMapping connectionId="conn-1" provider={provider} customers={[customer()]} onChanged={onChanged} />);
  expect(screen.getByTestId("backup-mapping-count-heading")).toHaveTextContent(heading);
  expect(screen.getByTestId("backup-mapping-summary")).toHaveTextContent(noun);
});
