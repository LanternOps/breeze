// The list of mappings: it is read whole, so search, filter, order and pages are
// of all of it, and none of them sends anything or loses what a row was given.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../../stores/auth";
import { isOff, psaRow as rowOf, psaRowAction as actionOf } from "../psa/psaListTestKit";
import { giveTabsRoom } from "../../testUtils/tabWidths";
import AccountingMappingWorkbench from "./AccountingMappingWorkbench";

const session = vi.hoisted(() => ({ denied: [] as string[] }));
vi.mock("../../lib/permissions", () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => !session.denied.includes(`${resource}:${action}`) }),
}));
vi.mock("../../lib/authScope", () => ({
  useJwtClaims: () => ({ status: "resolved", claims: { scope: "partner", orgId: null, partnerId: "partner-1" } }),
}));
const fetchWithAuthMock = vi.fn();
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const proposal = (n: number, over: Record<string, unknown> = {}) => ({
  breezeEntityType: "org", breezeEntityId: `org-${n}`, breezeDisplayName: `Customer ${String(n).padStart(3, "0")}`, remoteEntityType: "Customer",
  proposedRemoteId: null, proposedRemoteName: null, confidence: "none", linkStatus: "suggested", syncStatus: "pending", lastError: null, ...over,
});
let rows: ReturnType<typeof proposal>[] = [];
let mappingsStatus = 200;

const sent = () => fetchWithAuthMock.mock.calls
  .filter(([url, init]) => String(url).startsWith("/accounting") && (init as RequestInit | undefined)?.method)
  .map(([url, init]) => [(init as RequestInit).method, url, JSON.parse(String((init as RequestInit).body))]);
const names = () => within(screen.getByTestId("quickbooks-mapping-table")).getAllByRole("row").slice(1)
  .map((row) => /Customer \d+/.exec(row.textContent ?? "")![0]);
const search = (text: string) => fireEvent.change(screen.getByTestId("quickbooks-mapping-filter-search"), { target: { value: text } });
const inTable = (testId: string) => within(screen.getByTestId("quickbooks-mapping-table")).getByTestId(testId);

async function open(hash = "#quickbooks") {
  window.location.hash = hash;
  const view = render(<AccountingMappingWorkbench provider="quickbooks" defaultIncomeAccountRef="income-1" />);
  fireEvent.click(screen.getByTestId("quickbooks-mapping-load"));
  await screen.findByTestId("quickbooks-mapping-table");
  return view;
}

beforeEach(() => {
  session.denied = [];
  mappingsStatus = 200;
  rows = Array.from({ length: 120 }, (_, i) => proposal(i + 1));
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: "u1" } as never, preferencesUnread: false });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "PUT" || init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      return json({ data: {
        breezeEntityType: "org", breezeEntityId: body.breezeEntityId, remoteEntityType: "Customer", remoteEntityId: body.remoteEntityId ?? "made",
        proposedRemoteName: "Remote", linkStatus: body.decision ?? "confirmed", syncStatus: "synced", lastSyncedAt: null, lastError: null,
      } });
    }
    if (url.includes("/remote-candidates")) return json({ data: [{ id: "r-9", displayName: "Found customer" }] });
    if (url.includes("/mappings")) return json(mappingsStatus === 200 ? { data: rows } : { error: "The provider did not answer" }, mappingsStatus);
    return json({ data: [] });
  });
});

giveTabsRoom();

describe("the list of accounting mappings", () => {
  it("counts all of them and opens the later pages, from one read", async () => {
    await open();
    expect(screen.getByTestId("quickbooks-mapping-pager-range")).toHaveTextContent("1–50 of 120");
    fireEvent.click(screen.getByTestId("quickbooks-mapping-pager-last"));
    expect(names()).toHaveLength(20);
    expect(names().at(-1)).toBe("Customer 120");
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes("/mappings"))).toHaveLength(1);
  });

  it("finds a row by its name or the record it is matched with, and sends nothing for it", async () => {
    rows[110] = proposal(111, { proposedRemoteId: "r-1", proposedRemoteName: "Northwind (QBO)", confidence: "exact_name" });
    await open();
    search("northwind");
    expect(names()).toEqual(["Customer 111"]);
    search("customer 05");
    expect(names()).toHaveLength(10);
    search("nobody");
    expect(screen.getByText("No customers match")).toBeInTheDocument();
    expect(sent()).toEqual([]);
  });

  it("shows what still needs a decision with one press", async () => {
    rows = [proposal(1, { linkStatus: "confirmed" }), proposal(2), proposal(3, { linkStatus: "unlinked" }), proposal(4, { linkStatus: "create_new" }), proposal(5)];
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Still needs a decision" }));
    expect(names()).toEqual(["Customer 002", "Customer 005"]);
    expect(sent()).toEqual([]);
  });

  it("sorts all rows by name, match and record", async () => {
    rows = [proposal(2, { confidence: "exact_name", proposedRemoteId: "b", proposedRemoteName: "Bravo" }), proposal(1), proposal(3, { confidence: "existing_link", proposedRemoteId: "a", proposedRemoteName: "Alpha" })];
    await open();
    expect(names()).toEqual(["Customer 002", "Customer 001", "Customer 003"]);
    const sortBy = (column: string) => fireEvent.click(screen.getByTestId(`quickbooks-mapping-table-sort-${column}`));
    sortBy("name");
    expect(names()).toEqual(["Customer 001", "Customer 002", "Customer 003"]);
    sortBy("match");
    expect(names()).toEqual(["Customer 003", "Customer 001", "Customer 002"]);
    sortBy("remote");
    expect(names().slice(0, 2)).toEqual(["Customer 003", "Customer 002"]);
  });

  it("keeps a record that was found and chosen over a page, a search and another search in the row, and saves it with that row", async () => {
    await open();
    fireEvent.change(inTable("quickbooks-mapping-search-org-7"), { target: { value: "found" } });
    await waitFor(() => expect(within(inTable("quickbooks-mapping-remote-org-7")).getByRole("option", { name: "Found customer" })).toBeInTheDocument(), { timeout: 2000 });
    fireEvent.change(inTable("quickbooks-mapping-remote-org-7"), { target: { value: "r-9" } });
    fireEvent.click(screen.getByTestId("quickbooks-mapping-pager-next"));
    expect(names()).not.toContain("Customer 007");
    fireEvent.click(screen.getByTestId("quickbooks-mapping-pager-first"));
    search("customer 007");
    expect(inTable("quickbooks-mapping-search-org-7")).toHaveValue("found");
    fireEvent.change(inTable("quickbooks-mapping-search-org-7"), { target: { value: "" } });
    expect(inTable("quickbooks-mapping-remote-org-7")).toHaveValue("r-9");
    expect(inTable("quickbooks-mapping-remote-org-7")).toHaveDisplayValue("Found customer");
    expect(sent()).toEqual([]);
    fireEvent.click(actionOf(await rowOf("Customer 007"), "Confirm match")!);
    await waitFor(() => expect(sent()[0]).toEqual(["PUT", "/accounting/quickbooks/mappings", { breezeEntityType: "org", breezeEntityId: "org-7", decision: "confirmed", remoteEntityId: "r-9" }]));
  });

  it("asks the provider once for a row, though it is drawn for a desk and for a phone", async () => {
    await open();
    fireEvent.change(inTable("quickbooks-mapping-search-org-7"), { target: { value: "found" } });
    await waitFor(() => expect(within(inTable("quickbooks-mapping-remote-org-7")).getByRole("option", { name: "Found customer" })).toBeInTheDocument(), { timeout: 2000 });
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes("/remote-candidates"))).toHaveLength(1);
  });

  it("keeps a row that was just decided, with its new state, until the filter changes", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Still needs a decision" }));
    fireEvent.click(screen.getByTestId("quickbooks-mapping-pager-next"));
    const before = names();
    fireEvent.click(actionOf(await rowOf("Customer 060"), "Unlink")!);
    await waitFor(() => expect(inTable("quickbooks-mapping-linkstatus-org-60")).toHaveTextContent("Not linked"));
    expect(names()).toEqual(before);
    search("customer 060");
    expect(screen.queryByTestId("quickbooks-mapping-table-row-org-60")).toBeNull();
  });

  it("does not bring a decided row back into the filter when the filter is set again", async () => {
    await open();
    const needsDecision = () => fireEvent.click(screen.getByRole("button", { name: "Still needs a decision" }));
    needsDecision();
    fireEvent.click(actionOf(await rowOf("Customer 003"), "Unlink")!);
    await waitFor(() => expect(inTable("quickbooks-mapping-linkstatus-org-3")).toHaveTextContent("Not linked"));
    needsDecision();
    expect(names()).toContain("Customer 003");
    needsDecision();
    expect(names()).not.toContain("Customer 003");
  });

  it("offers Sync now only for a row that was decided, and says why", async () => {
    rows = [proposal(1), proposal(2, { linkStatus: "unlinked" }), proposal(3, { linkStatus: "confirmed", proposedRemoteId: "r" })];
    await open();
    expect(isOff(actionOf(await rowOf("Customer 003"), "Sync now"))).toBe(false);
    for (const name of ["Customer 001", "Customer 002"]) {
      const control = actionOf(await rowOf(name), "Sync now")!;
      expect(isOff(control)).toBe(true);
      expect(screen.getAllByText("Confirm a match or choose Create new first.").length).toBeGreaterThan(0);
    }
  });

  it("a refresh that was read before a decision does not undo it on screen", async () => {
    rows = [proposal(1), proposal(2)];
    await open();
    const before = [...rows];
    let late: (value: Response) => void = () => {};
    const answer = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) =>
      (!init?.method && url.includes("/mappings") ? new Promise<Response>((resolve) => { late = resolve; }) : answer(url, init)));
    fireEvent.click(screen.getByTestId("quickbooks-mapping-load"));
    fireEvent.click(actionOf(await rowOf("Customer 001"), "Unlink")!);
    await waitFor(() => expect(inTable("quickbooks-mapping-linkstatus-org-1")).toHaveTextContent("Not linked"));
    await act(async () => { late(await json({ data: before.map((p) => ({ ...p, breezeDisplayName: `${p.breezeDisplayName} again` })) })); });
    // The refresh arrived: the other row has what it read.
    expect(screen.getByTestId("quickbooks-mapping-table-row-org-2")).toHaveTextContent("Customer 002 again");
    expect(inTable("quickbooks-mapping-linkstatus-org-1")).toHaveTextContent("Not linked");
  });

  it("a search Breeze started for a row does not replace the record chosen meanwhile", async () => {
    rows = [proposal(1, { proposedRemoteId: "r-1", proposedRemoteName: "Picked" })];
    await open();
    let late: (value: Response) => void = () => {};
    const answer = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "POST") return json({ error: "The name exists", code: "duplicate_name", details: { remoteName: "Found customer" } }, 409);
      if (url.includes("/remote-candidates")) return new Promise<Response>((resolve) => { late = resolve; });
      return answer(url, init);
    });
    fireEvent.click(actionOf(await rowOf("Customer 001"), "Create new")!);
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes("/remote-candidates"))).toBe(true), { timeout: 2000 });
    fireEvent.click(actionOf(await rowOf("Customer 001"), "Unlink")!);
    await waitFor(() => expect(inTable("quickbooks-mapping-linkstatus-org-1")).toHaveTextContent("Not linked"));
    const chosen = (inTable("quickbooks-mapping-remote-org-1") as HTMLSelectElement).value;
    await act(async () => { late(await json({ data: [{ id: "r-9", displayName: "Found customer" }] })); });
    expect(within(inTable("quickbooks-mapping-remote-org-1")).getByRole("option", { name: "Found customer" })).toBeInTheDocument();
    expect(inTable("quickbooks-mapping-remote-org-1")).toHaveValue(chosen);
  });

  // One long name took the room of the record, which is what is decided here.
  it("caps the width of a name, which wraps and is never cut", async () => {
    rows = [proposal(1, { breezeDisplayName: "Customer 001 Supercalifragilisticexpialidociousantidisestablish" })];
    await open();
    const name = within(screen.getByTestId("quickbooks-mapping-table")).getByText(/Supercalifragilistic/);
    expect(name.closest(".min-w-0.sm\\:max-w-32")).toHaveClass("2xl:max-w-64");
    expect(name.closest("[data-testid=org-record-link]")).toHaveClass("[&>span]:whitespace-normal", "[&>span]:break-words");
  });

  it("keeps filter, search, order and page in the address, and opens them from there", async () => {
    const view = await open("#quickbooks-customers");
    search("customer");
    fireEvent.click(screen.getByTestId("quickbooks-mapping-table-sort-name"));
    fireEvent.click(screen.getByTestId("quickbooks-mapping-table-sort-name"));
    fireEvent.click(screen.getByTestId("quickbooks-mapping-pager-next"));
    const hash = window.location.hash;
    expect(hash).toMatch(/^#quickbooks-customers&/);
    expect(names()[0]).toBe("Customer 070");
    view.unmount();
    await open(hash);
    expect(names()[0]).toBe("Customer 070");
  });

  it("the other tab keeps what stands in the address, and a link with it opens that tab", async () => {
    await open("#quickbooks-customers&customers.q=12&q=acme");
    fireEvent.click(screen.getByTestId("quickbooks-mapping-tab-items"));
    expect(window.location.hash).toMatch(/^#quickbooks-items&/);
    expect(window.location.hash).toContain("customers.q=12");
    expect(window.location.hash).toContain("&q=acme");
    act(() => { window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(screen.getByTestId("quickbooks-mapping-tab-items")).toHaveAttribute("aria-selected", "true");
  });

  it("says that the mappings could not be read, and reads them again", async () => {
    mappingsStatus = 502;
    render(<AccountingMappingWorkbench provider="quickbooks" defaultIncomeAccountRef="income-1" />);
    fireEvent.click(screen.getByTestId("quickbooks-mapping-load"));
    expect(await screen.findByText("The provider did not answer")).toBeInTheDocument();
    expect(screen.queryByTestId("quickbooks-mapping-empty")).toBeNull();
    mappingsStatus = 200;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("quickbooks-mapping-table")).toBeInTheDocument();
  });

  it("keeps the rows when a refresh fails, and says so", async () => {
    await open();
    mappingsStatus = 500;
    fireEvent.click(screen.getByTestId("quickbooks-mapping-load"));
    expect(await screen.findByTestId("quickbooks-mapping-refresh-failed")).toHaveTextContent("What is shown may be out of date.");
    expect(names()).toHaveLength(50);
  });

  it("links a customer to its organization, and shows the matched record as text to who may not change it", async () => {
    session.denied = ["organizations:write"];
    rows = [proposal(1, { proposedRemoteId: "r", proposedRemoteName: "Remote one" })];
    await open();
    const row = await rowOf("Customer 001");
    expect(within(row).getByRole("link", { name: "Customer 001" })).toHaveAttribute("href", "/organizations/org-1");
    expect(row).toHaveTextContent("Remote one");
    expect(within(row).queryByRole("combobox")).toBeNull();
    expect(within(row).queryByRole("button")).toBeNull();
  });
});
