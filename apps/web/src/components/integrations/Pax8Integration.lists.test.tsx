// The two lists of the Pax8 page: the companies are read whole, the
// subscriptions come by page from the server. Neither saves anything by itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useAuthStore } from "../../stores/auth";
import { psaRow as rowOf } from "../psa/psaListTestKit";
import Pax8Integration from "./Pax8Integration";

vi.mock("../../lib/authScope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/authScope")>()),
  useJwtClaims: () => ({ status: "resolved", claims: { scope: "partner", orgId: null, partnerId: "partner-1" } }),
}));
const fetchWithAuthMock = vi.fn();
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock("../../lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/permissions")>()),
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock("../shared/Toast", () => ({ showToast }));

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const company = (n: number, over: Record<string, unknown> = {}) => ({
  pax8CompanyId: `c${n}`, pax8CompanyName: `Company ${String(n).padStart(3, "0")}`, status: "active", mappedOrgId: null, mappedOrgName: null,
  ignored: false, lastSeenAt: null, updatedAt: null, ...over,
});
const subscription = (id: string, over: Record<string, unknown> = {}) => ({
  id, pax8SubscriptionId: `pax8-${id}`, pax8CompanyId: "c1", pax8CompanyName: "Company 001", orgId: "org-1",
  productId: "p", productName: `Product ${id}`, vendorName: "Vendor", status: "active", billingTerm: "monthly",
  quantity: 2, lastSeenAt: "2026-12-01T10:00:00.000Z", unitPrice: "20.00", unitCost: "15.00", currencyCode: "USD", contractLineId: null, syncEnabled: null, ...over,
});
let companies: ReturnType<typeof company>[] = [];
let companiesStatus = 200;
let subscriptions: ReturnType<typeof subscription>[] = [];
/** Without an organization: left out of the plain answer, which says how many they are. */
let unmappedSubscriptions: ReturnType<typeof subscription>[] = [];
/** A server from before the orders and the count: it ignores what it does not know. */
let olderServer = false;
function subscriptionPage(url: string) {
  const q = new URL(url, "http://x").searchParams;
  const only = q.get("unmappedOnly") === "true";
  const term = (q.get("search") ?? "").toLowerCase();
  const found = (rows: typeof subscriptions) => rows.filter((row) => row.productName.toLowerCase().includes(term));
  const rows = found(only ? unmappedSubscriptions : subscriptions);
  const sort = q.get("sort");
  return {
    data: rows, pagination: { total: rows.length },
    ...(olderServer || only ? {} : { unmappedTotal: found(unmappedSubscriptions).length }),
    ...(olderServer || !sort ? {} : { sort, order: q.get("order") }),
  };
}
const subscriptionReads = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/pax8/subscriptions?"));

const saved = () => fetchWithAuthMock.mock.calls.filter(([url, init]) => String(url).startsWith("/pax8") && (init as RequestInit | undefined)?.method);
const table = () => screen.getByTestId("pax8-companies-table");
const names = () => within(table()).getAllByRole("row").slice(1).map((row) => /Company \d+/.exec(row.textContent ?? "")![0]);
const search = (text: string) => fireEvent.change(screen.getByTestId("pax8-companies-filter-search"), { target: { value: text } });
const filterBy = (name: string) => fireEvent.click(within(screen.getByTestId("pax8-companies-filter")).getByRole("button", { name }));
async function open(hash = "#pax8") {
  window.location.hash = hash;
  const view = render(<Pax8Integration />);
  await screen.findByTestId("pax8-companies-table");
  await waitFor(() => expect(within(table()).getAllByRole("option", { name: "Second org" }).length).toBeGreaterThan(0));
  return view;
}

beforeEach(() => {
  companiesStatus = 200;
  companies = Array.from({ length: 120 }, (_, i) => company(i + 1));
  subscriptions = [subscription("a")];
  unmappedSubscriptions = [];
  olderServer = false;
  showToast.mockClear();
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: "u1" } as never, preferencesUnread: false });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/pax8/companies/map") {
      const { pax8CompanyId, orgId } = JSON.parse(String(init?.body));
      companies = companies.map((c) => (c.pax8CompanyId === pax8CompanyId ? { ...c, mappedOrgId: orgId, mappedOrgName: orgId } : c));
    }
    if (init?.method) return json({ data: {} });
    if (url === "/pax8/integration") return json({ data: { id: "int-1", partnerId: "partner-1", name: "Pax8", isActive: true, lastSyncAt: null, lastSyncStatus: null, lastSyncError: null, hasClientId: true, hasClientSecret: true, hasWebhookSecret: false } });
    if (url === "/pax8/companies") return companiesStatus === 200 ? json({ data: companies }) : json({ error: "The companies are not there" }, companiesStatus);
    if (url.startsWith("/pax8/subscriptions")) return json(subscriptionPage(url));
    if (url.startsWith("/orgs/organizations")) return json({ data: [{ id: "org-1", name: "First org" }, { id: "org-2", name: "Second org" }] });
    return json({}, 404);
  });
});

/** Chooses an organization and saves it. */
const mapTo = (id: string, orgId: string) => {
  fireEvent.change(within(table()).getByTestId(`pax8-company-map-${id}`), { target: { value: orgId } });
  fireEvent.click(within(table()).getByTestId(`pax8-company-map-${id}-save`));
};

describe("the list of Pax8 companies", () => {
  it("counts all of them, and searches, sorts and pages without saving anything", async () => {
    companies[110] = company(111, { mappedOrgId: "org-2", mappedOrgName: "Second org" });
    await open();
    expect(screen.getByTestId("pax8-companies-pager-range")).toHaveTextContent("1–50 of 120");
    fireEvent.click(screen.getByTestId("pax8-companies-pager-last"));
    expect(names().at(-1)).toBe("Company 120");
    fireEvent.click(screen.getByTestId("pax8-companies-table-sort-company"));
    fireEvent.click(screen.getByTestId("pax8-companies-table-sort-company"));
    expect(names()[0]).toBe("Company 120");
    search("second org");
    expect(names()).toEqual(["Company 111"]);
    search("nobody");
    expect(screen.getByText("No companies match")).toBeInTheDocument();
    expect(saved()).toEqual([]);
  });

  it("filters the unmapped ones and the ones with a suggestion as the summary counts them", async () => {
    companies = [
      company(1), company(2, { mappedOrgId: "org-1", mappedOrgName: "First org" }), company(3, { ignored: true }),
      company(4, { suggestion: { status: "match", orgId: "org-2", orgName: "Second org", matchKey: "name" } }),
    ];
    await open();
    filterBy("Unmapped");
    expect(names()).toEqual(["Company 001", "Company 004"]);
    filterBy("With a suggestion");
    expect(names()).toEqual(["Company 004"]);
  });

  it("keeps a company that was just mapped, with its organization, until the filter changes", async () => {
    await open();
    filterBy("Unmapped");
    fireEvent.click(screen.getByTestId("pax8-companies-pager-next"));
    const before = names();
    mapTo("c60", "org-2");
    await waitFor(() => expect(within(table()).getByTestId("pax8-company-map-c60")).toHaveValue("org-2"));
    expect(names()).toEqual(before);
    search("company 060");
    expect(within(screen.getByTestId("pax8-companies")).queryByTestId("pax8-company-map-c60")).toBeNull();
  });

  it("a choice that is not saved stays through a search, and a suggestion that is taken ends it", async () => {
    companies = [company(1, { suggestion: { status: "match", orgId: "org-2", orgName: "Second org", matchKey: "name" } }), company(2)];
    await open();
    fireEvent.change(within(table()).getByTestId("pax8-company-map-c1"), { target: { value: "org-1" } });
    expect(saved()).toEqual([]);
    search("company 002");
    search("");
    expect(within(table()).getByTestId("pax8-company-map-c1")).toHaveValue("org-1");
    fireEvent.click(within(table()).getByTestId("pax8-company-suggestion-c1-accept"));
    await waitFor(() => expect(within(table()).queryByTestId("pax8-company-map-c1-save")).toBeNull());
    expect(within(table()).getByTestId("pax8-company-map-c1")).toHaveValue("org-2");
    expect(saved()).toHaveLength(1);
  });

  it("does not say that there are no companies while they are still read", async () => {
    let late: (value: Response) => void = () => {};
    const answer = fetchWithAuthMock.getMockImplementation()!;
    let connected = false;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/pax8/integration" && init?.method) { connected = true; return json({ id: "int-1", name: "Pax8" }); }
      if (url === "/pax8/integration" && !connected) return json({ data: null });
      if (url === "/pax8/companies") return new Promise<Response>((resolve) => { late = resolve; });
      return answer(url, init);
    });
    window.location.hash = "#pax8";
    render(<Pax8Integration />);
    fireEvent.change(await screen.findByTestId("pax8-client-id"), { target: { value: "id" } });
    fireEvent.change(screen.getByTestId("pax8-client-secret"), { target: { value: "secret" } });
    fireEvent.click(screen.getByTestId("pax8-save"));
    expect(await screen.findByTestId("pax8-companies-state-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("pax8-companies-empty")).toBeNull();
    await act(async () => { late(await json({ data: [] })); });
    expect(await screen.findByTestId("pax8-companies-empty")).toBeInTheDocument();
  });

  it("holds each company while its own mapping is saved", async () => {
    await open();
    const saves: Array<(value: Response) => void> = [];
    const answer = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) =>
      (url === "/pax8/companies/map" ? new Promise<Response>((resolve) => { saves.push(resolve); }) : answer(url, init)));
    const field = (id: string) => within(table()).getByTestId(`pax8-company-map-${id}`);
    mapTo("c1", "org-1");
    mapTo("c2", "org-2");
    await waitFor(() => expect(saves).toHaveLength(2));
    await act(async () => { saves[0]!(await json({ data: {} })); });
    await waitFor(() => expect(field("c1")).not.toHaveAttribute("aria-disabled"));
    expect(field("c2")).toHaveAttribute("aria-disabled", "true");
  });

  it("names the organization a company is mapped to also when it is not among the ones read", async () => {
    companies = [company(1, { mappedOrgId: "org-9", mappedOrgName: "Elsewhere" })];
    await open();
    expect(within(table()).getByRole("combobox", { name: "Breeze organization of Company 001" })).toHaveDisplayValue("Elsewhere");
  });

  it("says that the companies could not be read, not that there are none, and reads them again", async () => {
    companiesStatus = 500;
    window.location.hash = "#pax8";
    render(<Pax8Integration />);
    expect(await screen.findByText("The companies are not there")).toBeInTheDocument();
    expect(screen.queryByTestId("pax8-companies-empty")).toBeNull();
    companiesStatus = 200;
    fireEvent.click(screen.getByTestId("pax8-companies-state-retry"));
    expect(await screen.findByTestId("pax8-companies-table")).toBeInTheDocument();
  });

  it("keeps the rows, and says so, when they cannot be read again", async () => {
    await open();
    companiesStatus = 500;
    mapTo("c1", "org-2");
    expect(await screen.findByTestId("pax8-companies-refresh-failed")).toBeInTheDocument();
    expect(names()).toHaveLength(50);
  });

  it("opens with the search, the order and the page of the address, each list its own", async () => {
    await open("#pax8&companies.q=company&companies.sort=company.desc&companies.page=2&subscriptions.q=cloud");
    expect(screen.getByTestId("pax8-companies-filter-search")).toHaveValue("company");
    expect(names()[0]).toBe("Company 070");
    expect(screen.getByTestId("pax8-subscriptions-search")).toHaveValue("cloud");
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith("/pax8/subscriptions?page=1&limit=50&search=cloud", expect.anything()));
  });
});

describe("the list of Pax8 subscriptions", () => {
  it("shows money and quantities in the shared format, and never a zero for a number that is missing", async () => {
    subscriptions = [subscription("big", { quantity: 1234, unitCost: "1234.5" }), subscription("bare", { quantity: null, unitCost: null }), subscription("plain", { currencyCode: null }), subscription("unread", { quantity: "0.00", quantityKnown: false })];
    await open();
    const big = await rowOf("Product big");
    expect(big).toHaveTextContent("1,234");
    expect(big).toHaveTextContent("$1,234.50");
    const bare = await rowOf("Product bare");
    expect(within(bare).getAllByText("Not reported").length).toBeGreaterThanOrEqual(2);
    expect(bare.textContent!.replace("Company 001", "")).not.toMatch(/0/);
    expect(await rowOf("Product unread")).toHaveTextContent("Not reported");
    // Without a currency the amount is not called dollars.
    expect(await rowOf("Product plain")).toHaveTextContent("15.00 Pax8 sent no currency.");
    expect(await rowOf("Product plain")).not.toHaveTextContent("$");
  });

  it("names and links the organization of a subscription", async () => {
    await open();
    expect(await within(await rowOf("Product a")).findByRole("link", { name: "First org" })).toHaveAttribute("href", "/organizations/org-1");
  });

  it("asks the server for the order of a pressed header, over all pages", async () => {
    await open("#pax8&subscriptions.page=2");
    await screen.findByTestId("pax8-subscriptions-table");
    fireEvent.click(screen.getByTestId("pax8-subscriptions-table-sort-quantity"));
    await waitFor(() => expect(subscriptionReads().at(-1)).toBe("/pax8/subscriptions?page=1&limit=50&sort=quantity&order=asc"));
    fireEvent.click(screen.getByTestId("pax8-subscriptions-table-sort-quantity"));
    await waitFor(() => expect(subscriptionReads().at(-1)).toBe("/pax8/subscriptions?page=1&limit=50&sort=quantity&order=desc"));
    await rowOf("Product a");
    expect(screen.getByTestId("pax8-subscriptions-table-sort-product")).toBeInTheDocument();
    expect(screen.getByTestId("pax8-subscriptions-table-sort-company")).toBeInTheDocument();
    // Amounts of several currencies have no common order.
    expect(screen.queryByTestId("pax8-subscriptions-table-sort-unitCost")).toBeNull();
  });

  it.each([["lastSeen", "lastSeen.desc"], ["status", "status.asc"]])("opens in the order by %s that the address names", async (key, sort) => {
    await open(`#pax8&subscriptions.sort=${sort}`);
    await rowOf("Product a");
    expect(subscriptionReads().at(-1)).toContain(`sort=${key}&order=${sort.split(".")[1]}`);
  });

  it.each(["unitCost.asc", "pax8Status.desc"])("opens as without an order when the address names %s, which the server does not know", async (sort) => {
    await open(`#pax8&subscriptions.sort=${sort}`);
    await rowOf("Product a");
    expect(subscriptionReads().every((url) => !url.includes("sort="))).toBe(true);
  });

  it("does not claim an order that an older server did not use", async () => {
    olderServer = true;
    await open("#pax8&subscriptions.sort=quantity.desc");
    await rowOf("Product a");
    await waitFor(() => expect(subscriptionReads().at(-1)).toBe("/pax8/subscriptions?page=1&limit=50"));
    // It says so, and offers no order from then on.
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
    expect(document.querySelector('[data-testid^="pax8-subscriptions-table-sort-"]')).toBeNull();
    expect(screen.queryByTestId("pax8-subscriptions-left-out")).toBeNull();
  });

  it("says how many subscriptions of companies without an organization are not shown, and shows exactly those", async () => {
    unmappedSubscriptions = [subscription("cloud x", { orgId: null }), subscription("cloud y", { orgId: null }), subscription("mail z", { orgId: null })];
    await open();
    await rowOf("Product a");
    expect(screen.getByTestId("pax8-subscriptions-left-out")).toHaveTextContent("3 subscriptions of companies without a Breeze organization are not in this list.");
    // The count is of the search, as the list it opens is.
    fireEvent.change(screen.getByTestId("pax8-subscriptions-search"), { target: { value: "cloud" } });
    await waitFor(() => expect(screen.getByTestId("pax8-subscriptions-left-out")).toHaveTextContent("2 subscriptions"));
    fireEvent.click(screen.getByTestId("pax8-subscriptions-show-unmapped"));
    await rowOf("Product cloud x");
    expect(subscriptionReads().at(-1)).toBe("/pax8/subscriptions?page=1&limit=50&search=cloud&unmappedOnly=true");
    expect(screen.getByTestId("pax8-subscriptions-pager-range")).toHaveTextContent("of 2");
    expect(screen.queryByTestId("pax8-subscriptions-left-out")).toBeNull();
  });

  it("says nothing of what is left out while the answer to another search is on its way, and after it failed", async () => {
    unmappedSubscriptions = [subscription("cloud x", { orgId: null }), subscription("mail z", { orgId: null })];
    await open();
    await rowOf("Product a");
    expect(screen.getByTestId("pax8-subscriptions-left-out")).toHaveTextContent("2 subscriptions");
    const answer = fetchWithAuthMock.getMockImplementation()!;
    let late: (value: Response) => void = () => {};
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) =>
      (url.includes("search=cloud") ? new Promise<Response>((resolve) => { late = resolve; }) : answer(url, init)));
    fireEvent.change(screen.getByTestId("pax8-subscriptions-search"), { target: { value: "cloud" } });
    // The number of the former search would stand beside the new one, and the button would open other rows than it says.
    expect(screen.queryByTestId("pax8-subscriptions-left-out")).toBeNull();
    await waitFor(() => expect(subscriptionReads().at(-1)).toContain("search=cloud"));
    expect(screen.queryByTestId("pax8-subscriptions-left-out")).toBeNull();
    await act(async () => { late(await json({ error: "down" }, 500)); });
    const retry = await screen.findByTestId("pax8-subscriptions-state-retry");
    expect(screen.queryByTestId("pax8-subscriptions-left-out")).toBeNull();
    fireEvent.click(retry);
    expect(screen.queryByTestId("pax8-subscriptions-left-out")).toBeNull();
    await act(async () => { late(await answer("/pax8/subscriptions?page=1&limit=50&search=cloud")); });
    expect(await screen.findByTestId("pax8-subscriptions-left-out")).toHaveTextContent("1 subscription");
  });

  it("opens with the unmapped subscriptions that the address asks for", async () => {
    unmappedSubscriptions = [subscription("x", { orgId: null })];
    await open("#pax8");
    fireEvent.click(await screen.findByTestId("pax8-subscriptions-show-unmapped"));
    await rowOf("Product x");
    const address = window.location.hash;
    document.body.innerHTML = "";
    fetchWithAuthMock.mockClear();
    await open(address);
    await rowOf("Product x");
    expect(subscriptionReads()[0]).toContain("unmappedOnly=true");
  });

  it("does not say that there are no subscriptions while it leaves some out", async () => {
    subscriptions = [];
    unmappedSubscriptions = [subscription("x", { orgId: null })];
    await open();
    expect(await screen.findByTestId("pax8-subscriptions-left-out")).toHaveTextContent("1 subscription of companies without a Breeze organization is not in this list.");
    expect(screen.queryByText(/No subscriptions yet/)).toBeNull();
    expect(screen.getByTestId("pax8-subscriptions-empty")).toHaveTextContent("This list has no subscriptions of companies with a Breeze organization.");
  });
});
