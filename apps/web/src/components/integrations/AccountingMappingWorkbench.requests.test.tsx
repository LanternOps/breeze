// A mapping decides who is billed: what each action of a row sends, with which
// ids, and to whom it is offered, whatever the list around the rows looks like.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useAuthStore } from "../../stores/auth";
import { isOff, psaRow as rowOf, psaRowAction as actionOf } from "../psa/psaListTestKit";
import AccountingMappingWorkbench from "./AccountingMappingWorkbench";

const session = vi.hoisted(() => ({ denied: [] as string[], scope: "partner" }));
vi.mock("../../lib/permissions", () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => !session.denied.includes(`${resource}:${action}`) }),
}));
vi.mock("../../lib/authScope", () => ({
  useJwtClaims: () => ({ status: "resolved", claims: { scope: session.scope, orgId: null, partnerId: "partner-1" } }),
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

const KIND = {
  customers: { entityType: "org", remoteEntityType: "Customer" },
  items: { entityType: "catalog_item", remoteEntityType: "Item" },
} as const;
type Tab = keyof typeof KIND;

const proposals = (tab: Tab) => [1, 2, 3].map((n) => ({
  breezeEntityType: KIND[tab].entityType,
  breezeEntityId: `${tab}-${n}`,
  breezeDisplayName: `Record ${n}`,
  remoteEntityType: KIND[tab].remoteEntityType,
  proposedRemoteId: `remote-${n}`,
  proposedRemoteName: `Remote ${n}`,
  confidence: "exact_name",
  linkStatus: n === 3 ? "unlinked" : n === 2 ? "confirmed" : "suggested",
  syncStatus: "pending",
  lastError: null,
}));

const sent = () => fetchWithAuthMock.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method)
  .map(([url, init]) => [(init as RequestInit).method, url, JSON.parse(String((init as RequestInit).body))]);

async function open(tab: Tab, provider: "quickbooks" | "xero" = "quickbooks") {
  window.location.hash = `#${provider}-${tab}`;
  render(<AccountingMappingWorkbench provider={provider} defaultIncomeAccountRef="income-1" />);
  fireEvent.click(screen.getByTestId(`${provider}-mapping-load`));
  await rowOf("Record 2");
}

beforeEach(() => {
  session.denied = [];
  session.scope = "partner";
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: "u1" } as never, preferencesUnread: false });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "PUT" || init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      return json({ data: {
        breezeEntityType: body.breezeEntityType, breezeEntityId: body.breezeEntityId, remoteEntityType: "Customer",
        remoteEntityId: body.remoteEntityId ?? null, linkStatus: body.decision ?? "confirmed", syncStatus: "synced",
        lastSyncedAt: null, lastError: null,
      } });
    }
    if (url.includes("/income-accounts")) return json({ data: [{ id: "income-1", displayName: "Sales", accountType: "Income" }] });
    return json({ data: proposals(url.includes("catalog_item") ? "items" : "customers") });
  });
});

describe("the requests of an accounting mapping", () => {
  it.each(["customers", "items"] as const)("reads the %s in one request, and sends nothing by itself", async (tab) => {
    await open(tab);
    const reads = fetchWithAuthMock.mock.calls.map(([url]) => url).filter((url) => String(url).includes("/mappings"));
    expect(reads).toEqual([`/accounting/quickbooks/mappings?entityType=${KIND[tab].entityType}`]);
    expect(sent()).toEqual([]);
  });

  it.each(["customers", "items"] as const)("confirms the record shown in the row of %s, and sends the row at once", async (tab) => {
    await open(tab);
    fireEvent.click(actionOf(await rowOf("Record 2"), "Confirm match")!);
    const entity = { breezeEntityType: KIND[tab].entityType, breezeEntityId: `${tab}-2` };
    await waitFor(() => expect(sent()).toEqual([
      ["PUT", "/accounting/quickbooks/mappings", { ...entity, decision: "confirmed", remoteEntityId: "remote-2" }],
      ["POST", "/accounting/quickbooks/mappings/sync", entity],
    ]));
  });

  it("creates a new record for the row, without the id of the record that was suggested", async () => {
    await open("customers", "xero");
    fireEvent.click(actionOf(await rowOf("Record 1"), "Create new")!);
    const entity = { breezeEntityType: "org", breezeEntityId: "customers-1" };
    await waitFor(() => expect(sent()).toEqual([
      ["PUT", "/accounting/xero/mappings", { ...entity, decision: "create_new" }],
      ["POST", "/accounting/xero/mappings/sync", entity],
    ]));
  });

  it("unlinks the row, and sends nothing after it", async () => {
    await open("customers");
    fireEvent.click(actionOf(await rowOf("Record 2"), "Unlink")!);
    await waitFor(() => expect(sent()).toEqual([
      ["PUT", "/accounting/quickbooks/mappings", { breezeEntityType: "org", breezeEntityId: "customers-2", decision: "unlinked" }],
    ]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent()).toHaveLength(1);
  });

  it("sends the row again without another decision", async () => {
    await open("customers");
    fireEvent.click(actionOf(await rowOf("Record 2"), "Sync now")!);
    await waitFor(() => expect(sent()).toEqual([
      ["POST", "/accounting/quickbooks/mappings/sync", { breezeEntityType: "org", breezeEntityId: "customers-2" }],
    ]));
  });
});

describe("which action of an accounting mapping is offered, and to whom", () => {
  const ACTIONS = ["Confirm match", "Create new", "Unlink", "Sync now"];
  const offered = async (name: string) => {
    const row = await rowOf(name);
    return ACTIONS.filter((action) => {
      const control = actionOf(row, action);
      return control !== null && !isOff(control);
    });
  };

  it("a row that is not linked has nothing to unlink, and one that is not decided nothing to sync", async () => {
    await open("customers");
    expect(await offered("Record 1")).toEqual(["Confirm match", "Create new", "Unlink"]);
    expect(await offered("Record 2")).toEqual(ACTIONS);
    expect(await offered("Record 3")).toEqual(["Confirm match", "Create new"]);
  });

  it.each([
    ["customers", "accounting:manage"],
    ["customers", "organizations:write"],
    ["items", "accounting:manage"],
    ["items", "catalog:write"],
  ] as const)("no action on %s without %s", async (tab, right) => {
    session.denied = [right];
    await open(tab);
    expect(await offered("Record 1")).toEqual([]);
    expect(await offered("Record 2")).toEqual([]);
  });

  it("the right for the other kind of record takes nothing away, and system scope needs none", async () => {
    session.denied = ["catalog:write"];
    await open("customers");
    expect(await offered("Record 2")).toEqual(ACTIONS);
    session.denied = ["accounting:manage", "organizations:write"];
    session.scope = "system";
    cleanup();
    await open("customers");
    expect(await offered("Record 2")).toEqual(ACTIONS);
  });
});
