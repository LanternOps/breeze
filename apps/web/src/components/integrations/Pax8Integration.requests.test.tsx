// A mapping decides who is billed: what each action on a Pax8 company and on a
// subscription sends, with which ids, whatever the lists around them look like.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useAuthStore } from "../../stores/auth";
import { isOff, psaRow as rowOf, psaRowAction as actionOf } from "../psa/psaListTestKit";
import Pax8Integration from "./Pax8Integration";

const session = vi.hoisted(() => ({ scope: "partner" }));
vi.mock("../../lib/authScope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/authScope")>()),
  useJwtClaims: () => ({ status: "resolved", claims: { scope: session.scope, orgId: null, partnerId: "partner-1" } }),
}));
const fetchWithAuthMock = vi.fn();
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("./LinkSubscriptionPicker", () => ({
  default: ({ integrationId, subscription }: { integrationId: string; subscription: unknown }) => (
    <div data-testid="picker">{JSON.stringify({ integrationId, subscription })}</div>
  ),
}));

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

const company = (id: string, over: Record<string, unknown> = {}) => ({
  pax8CompanyId: id, pax8CompanyName: `Company ${id}`, status: "active", mappedOrgId: null, mappedOrgName: null,
  ignored: false, lastSeenAt: null, updatedAt: null, ...over,
});
const subscription = (id: string, over: Record<string, unknown> = {}) => ({
  id, pax8SubscriptionId: `pax8-${id}`, pax8CompanyId: "c1", pax8CompanyName: "Company c1", orgId: "org-1",
  productId: "p", productName: `Product ${id}`, vendorName: "Vendor", status: "active", billingTerm: "monthly",
  quantity: 2, unitPrice: "20.00", unitCost: "15.00", currencyCode: "USD", contractLineId: null, syncEnabled: null, ...over,
});
const COMPANIES = [
  company("c1"),
  company("c2", { mappedOrgId: "org-1", mappedOrgName: "First org" }),
  company("c3", { suggestion: { status: "match", orgId: "org-2", orgName: "Second org", matchKey: "name" } }),
];
const SUBSCRIPTIONS = [
  subscription("open"),
  subscription("observed", { contractLineId: "line-1", syncEnabled: true }),
  subscription("paused", { contractLineId: "line-2", syncEnabled: false }),
  subscription("unmapped", { orgId: null }),
];

const sent = () => fetchWithAuthMock.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method)
  .map(([url, init]) => [(init as RequestInit).method, url, JSON.parse(String((init as RequestInit).body))]);

async function open() {
  render(<Pax8Integration />);
  await rowOf("Product observed");
  await waitFor(() => expect(within(screen.getByTestId("pax8-companies-table")).getAllByRole("option", { name: "Second org" }).length).toBeGreaterThan(0));
}
const organizationOf = async (name: string) => within(await rowOf(name)).getByRole("combobox");
const saveOf = async (name: string) => fireEvent.click(within(await rowOf(name)).getByRole("button", { name: `Save: ${name}` }));

beforeEach(() => {
  session.scope = "partner";
  window.localStorage.clear();
  window.location.hash = "#pax8";
  useAuthStore.setState({ user: { id: "u1" } as never, preferencesUnread: false });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method) return json({ data: {} });
    if (url === "/pax8/integration") return json({ data: { id: "int-1", partnerId: "partner-1", name: "Pax8", isActive: true, lastSyncAt: null, lastSyncStatus: null, lastSyncError: null, hasClientId: true, hasClientSecret: true, hasWebhookSecret: false } });
    if (url === "/pax8/companies") return json({ data: COMPANIES });
    if (url.startsWith("/pax8/subscriptions")) return json({ data: SUBSCRIPTIONS, pagination: { total: SUBSCRIPTIONS.length } });
    if (url.startsWith("/orgs/organizations")) return json({ data: [{ id: "org-1", name: "First org" }, { id: "org-2", name: "Second org" }] });
    return json({}, 404);
  });
});

describe("the requests of the Pax8 companies", () => {
  it("reads the companies and the first page of the subscriptions, and sends nothing by itself", async () => {
    await open();
    const reads = fetchWithAuthMock.mock.calls.map(([url]) => String(url));
    expect(reads).toContain("/pax8/companies");
    const subscriptionReads = fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith("/pax8/subscriptions"));
    expect(subscriptionReads.length).toBeGreaterThan(0);
    for (const [url, options] of subscriptionReads) {
      expect(Object.fromEntries(new URL(String(url), "http://x").searchParams)).toEqual({ page: "1", limit: "50" });
      // The list is the partner's, whatever organization is selected.
      expect(options).toMatchObject({ skipOrgIdInjection: true });
    }
    expect(sent()).toEqual([]);
  });

  it("maps the company of the row to the organization that is chosen and saved", async () => {
    await open();
    fireEvent.change(await organizationOf("Company c1"), { target: { value: "org-2" } });
    expect(sent()).toEqual([]);
    await saveOf("Company c1");
    await waitFor(() => expect(sent()).toEqual([
      ["POST", "/pax8/companies/map", { integrationId: "int-1", pax8CompanyId: "c1", orgId: "org-2" }],
    ]));
  });

  it("takes the mapping of the row away", async () => {
    await open();
    fireEvent.change(await organizationOf("Company c2"), { target: { value: "" } });
    await saveOf("Company c2");
    fireEvent.click(await screen.findByTestId("pax8-company-move-confirm"));
    await waitFor(() => expect(sent()).toEqual([
      ["POST", "/pax8/companies/map", { integrationId: "int-1", pax8CompanyId: "c2", orgId: null }],
    ]));
  });

  it("takes the suggestion of the row, and says that it was one", async () => {
    await open();
    fireEvent.click(within(await rowOf("Company c3")).getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(sent()).toEqual([
      ["POST", "/pax8/companies/map", { integrationId: "int-1", pax8CompanyId: "c3", orgId: "org-2", source: "suggestion" }],
    ]));
  });
});

describe("the requests of the Pax8 subscriptions", () => {
  const press = async (row: string, action: string) => fireEvent.click(actionOf(await rowOf(row), action)!);

  it.each([
    ["observed", "Pause observations", "line-1", false],
    ["paused", "Resume observations", "line-2", true],
  ])("the %s subscription: %s", async (id, action, contractLineId, syncEnabled) => {
    await open();
    await press(`Product ${id}`, action);
    await waitFor(() => expect(sent()).toEqual([
      ["POST", "/pax8/subscriptions/link", { integrationId: "int-1", subscriptionSnapshotId: id, contractLineId, syncEnabled }],
    ]));
  });

  it("unlinks the subscription of the row", async () => {
    await open();
    await press("Product observed", "Unlink");
    await waitFor(() => expect(sent()).toEqual([
      ["DELETE", "/pax8/subscriptions/link", { integrationId: "int-1", subscriptionSnapshotId: "observed" }],
    ]));
  });

  it.each([["open", "Link for observation"], ["observed", "Change link"]])("the %s subscription: %s opens the choice of a contract line for it, and sends nothing", async (id, action) => {
    await open();
    await press(`Product ${id}`, action);
    expect(JSON.parse((await screen.findByTestId("picker")).textContent!)).toEqual({
      integrationId: "int-1",
      subscription: { id, orgId: "org-1", productName: `Product ${id}`, quantity: 2, unitPrice: "20.00" },
    });
    expect(sent()).toEqual([]);
  });

  it("offers each subscription what fits it", async () => {
    await open();
    const ACTIONS = ["Link for observation", "Change link", "Pause observations", "Resume observations", "Unlink"];
    const offered = async (id: string) => {
      const row = await rowOf(`Product ${id}`);
      return ACTIONS.filter((action) => { const control = actionOf(row, action); return control !== null && !isOff(control); });
    };
    expect(await offered("open")).toEqual(["Link for observation"]);
    expect(await offered("observed")).toEqual(["Change link", "Pause observations", "Unlink"]);
    expect(await offered("paused")).toEqual(["Change link", "Resume observations", "Unlink"]);
    expect(await offered("unmapped")).toEqual([]);
    expect(await rowOf("Product unmapped")).toHaveTextContent("Map company first");
  });
});

it("reads and offers nothing in the scope of one organization", async () => {
  session.scope = "organization";
  render(<Pax8Integration />);
  await screen.findByTestId("pax8-org-scope");
  expect(fetchWithAuthMock).not.toHaveBeenCalled();
});
