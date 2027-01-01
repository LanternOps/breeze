import "@/lib/i18n";
import type { ComponentType } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What the connection cards say when a read fails, and what they ask before a
 * vendor's organization, site or company moves to another organization.
 */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
const jwt = vi.hoisted(() => ({ claims: { scope: "partner", orgId: null as string | null, partnerId: "p-1" } }));
vi.mock("@/lib/authScope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authScope")>()),
  useJwtClaims: () => ({ status: "resolved", claims: jwt.claims }),
  getJwtClaims: () => jwt.claims,
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock("../shared/Toast", () => ({ showToast }));

import { useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import AccountingConnectionPanel from "./AccountingConnectionPanel";
import EdrProvidersIntegration from "./EdrProvidersIntegration";
import HuntressIntegration from "./HuntressIntegration";
import Pax8Integration from "./Pax8Integration";
import SecurityIntegration from "./SecurityIntegration";
import UnifiIntegration from "./UnifiIntegration";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const PARTNER = { scope: "partner", orgId: null, partnerId: "p-1" };
const ORG_USER = { scope: "organization", orgId: "org-a", partnerId: "p-1" };
const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { id: "u-1", canManagePartnerWide: true, permissions: grants.map((g) => ({ resource: g.split(":")[0], action: g.split(":")[1] })) } as never,
});

type Answer = (init?: RequestInit & { orgIdOverride?: string | null }) => Response | Promise<Response>;
/** By method and path, without the query; what is not here answers 404. */
let server: Record<string, Answer>;
const sent = (method: string, path: string) =>
  fetchWithAuth.mock.calls.filter(([url, init]) => String(url).split("?")[0] === path && (init?.method ?? "GET") === method);
const bodyOf = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body));

const stamp = "2026-06-18T12:00:00.000Z";
const ORGS = [{ id: "org-a", name: "Acme" }, { id: "org-b", name: "Borealis" }];
const counts = { totalAgents: 7, mappedAgents: 5, unmappedAgents: 2, offlineAgents: 0 };

let huntress: Record<string, unknown> | null;
let sentinel: Record<string, unknown> | null;
let pax8: Record<string, unknown> | null;
/** The organization the vendor's "Contoso" is mapped to, as the server has it now. */
let contoso: string | null;
const nameOf = (id: string | null) => (id === "org-gone" ? "Former customer" : (ORGS.find((o) => o.id === id)?.name ?? null));
const remap: Answer = (init) => {
  contoso = JSON.parse(String(init?.body)).orgId;
  return json({ success: true, data: {} });
};

beforeEach(() => {
  window.history.replaceState({}, "", "/integrations");
  jwt.claims = PARTNER;
  signIn("*:*");
  showToast.mockReset();
  useOrgStore.setState({ currentOrgId: "org-a", allOrgs: false, organizations: ORGS as never });
  contoso = "org-a";
  const common = { isActive: true, lastSyncAt: stamp, lastSyncStatus: "success", lastSyncError: null, createdAt: stamp, updatedAt: stamp, partnerId: "p-1" };
  huntress = { ...common, id: "h-1", name: "Huntress prod", accountId: "acc-1", hasWebhookSecret: true, hasAccountKey: true };
  sentinel = { ...common, id: "s-1", name: "S1 prod", managementUrl: "https://s1.example.com" };
  pax8 = { ...common, id: "x-1", name: "Pax8 prod", hasClientId: true, hasClientSecret: true, hasWebhookSecret: false };
  server = {
    "GET /orgs/organizations": () => json({ data: ORGS }),
    "GET /huntress/integration": () => json({ data: huntress }),
    "POST /huntress/integration": () => json({ id: "h-1" }),
    "GET /huntress/status": () => json({ coverage: counts, incidents: { open: 0, bySeverity: [], byStatus: [] } }),
    "GET /huntress/incidents": () => json({ data: [] }),
    "GET /huntress/organizations": () => json({ data: [{
      huntressOrgId: "v-1", huntressOrgName: "Contoso", huntressOrgKey: "contoso", huntressAccountId: "acc-1",
      agentsCount: 3, incidentsCount: 1, mappedOrgId: contoso, mappedOrgName: nameOf(contoso), lastSeenAt: null,
    }] }),
    "POST /huntress/organizations/map": remap,
    "GET /s1/integration": () => json({ data: sentinel }),
    "POST /s1/integration": () => json({ data: sentinel }),
    "GET /s1/status": () => json({ mapped: true, summary: { totalAgents: 7, mappedDevices: 5, infectedAgents: 0, activeThreats: 0, highOrCriticalThreats: 0, pendingActions: 0 } }),
    "GET /s1/sites": () => json({ integrationId: "s-1", data: [
      { s1SiteId: "v-1", s1SiteName: "Contoso", agentsCount: 3, mappedOrgId: contoso, mappedOrgName: nameOf(contoso), provisional: false },
    ] }),
    "POST /s1/organizations/map": remap,
    "GET /pax8/integration": () => json({ data: pax8 }),
    "GET /pax8/companies": () => json({ data: [
      { pax8CompanyId: "v-1", pax8CompanyName: "Contoso", status: "Active", mappedOrgId: contoso, mappedOrgName: nameOf(contoso), ignored: false, lastSeenAt: null, updatedAt: null },
    ] }),
    "GET /pax8/subscriptions": () => json({ data: [], total: 0 }),
    "POST /pax8/companies/map": remap,
  };
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) =>
    (server[`${init?.method ?? "GET"} ${url.split("?")[0]}`] ?? (() => json({}, 404)))(init));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null });
  vi.restoreAllMocks();
});

const MAPPED = [
  { vendor: "Huntress", Card: HuntressIntegration, map: "/huntress/organizations/map", list: "GET /huntress/organizations", question: "huntress-org-move", body: { huntressOrgId: "v-1" }, says: /From the next sync on.*go to Borealis/ },
  { vendor: "SentinelOne", Card: SecurityIntegration, map: "/s1/organizations/map", list: "GET /s1/sites", question: "s1-site-move", body: { s1SiteId: "v-1" }, says: /next syncs put its agents and threats under Borealis/ },
  { vendor: "Pax8", Card: Pax8Integration, map: "/pax8/companies/map", list: "GET /pax8/companies", question: "pax8-company-move", body: { pax8CompanyId: "v-1" }, says: /subscriptions go to Borealis right away/ },
] as const;

describe.each(MAPPED)("$vendor: a mapping that exists asks before it changes", ({ Card, map, list, question, body, says }) => {
  const field = async () => (await screen.findAllByRole("combobox", { name: /Contoso/ }))[0] as HTMLSelectElement;
  const choose = async (orgId: string) => fireEvent.change(await field(), { target: { value: orgId } });

  it("names both organizations, sends nothing until it is confirmed, and keeps the field as it is", async () => {
    render(<Card />);
    await choose("org-b");
    const dialog = await screen.findByTestId(question);
    expect(dialog).toHaveTextContent("Change the organization of Contoso?");
    expect(dialog).toHaveTextContent("mapped to Acme");
    expect(dialog).toHaveTextContent(says);
    expect((await field()).value).toBe("org-a");
    expect(sent("POST", map)).toHaveLength(0);

    fireEvent.click(screen.getByTestId(`${question}-confirm`));
    await waitFor(() => expect(screen.queryByTestId(question)).toBeNull());
    expect(sent("POST", map)).toHaveLength(1);
    expect(bodyOf(sent("POST", map)[0]!)).toMatchObject({ ...body, orgId: "org-b" });
    await waitFor(async () => expect((await field()).value).toBe("org-b"));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
  });

  it("cancelled, nothing is sent and the mapping stays", async () => {
    render(<Card />);
    await choose("org-b");
    await screen.findByTestId(question);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId(question)).toBeNull());
    expect(sent("POST", map)).toHaveLength(0);
    expect((await field()).value).toBe("org-a");
  });

  it("asks before it is unmapped and says what stays", async () => {
    render(<Card />);
    await choose("");
    const dialog = await screen.findByTestId(question);
    expect(dialog).toHaveTextContent("Remove the mapping of Contoso?");
    expect(dialog).toHaveTextContent("mapped to Acme");
    expect(sent("POST", map)).toHaveLength(0);
    fireEvent.click(screen.getByTestId(`${question}-confirm`));
    await waitFor(() => expect(sent("POST", map)).toHaveLength(1));
    expect(bodyOf(sent("POST", map)[0]!)).toMatchObject({ orgId: null });
  });

  it("a first mapping is sent without a question", async () => {
    contoso = null;
    render(<Card />);
    await choose("org-b");
    await waitFor(() => expect(sent("POST", map)).toHaveLength(1));
    expect(screen.queryByTestId(question)).toBeNull();
  });

  it("shows the organization it is mapped to, also when that one is not among those to choose from", async () => {
    contoso = "org-gone";
    render(<Card />);
    expect((await field()).selectedOptions[0]).toHaveTextContent("Former customer");
    await choose("org-b");
    expect(await screen.findByTestId(question)).toHaveTextContent("mapped to Former customer");
  });

  it("refused, it says so once and the question stays with the old mapping", async () => {
    server[`POST ${map}`] = () => json({ error: "Not this one" }, 400);
    render(<Card />);
    await choose("org-b");
    fireEvent.click(await screen.findByTestId(`${question}-confirm`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: "Not this one" })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId(question)).toBeInTheDocument();
    expect((await field()).value).toBe("org-a");
  });

  it("without an answer it reads the list again, and closes the question when the change is there", async () => {
    server[`POST ${map}`] = (init) => { void remap(init); return json({ error: "gateway" }, 502); };
    render(<Card />);
    await choose("org-b");
    fireEvent.click(await screen.findByTestId(`${question}-confirm`));
    await waitFor(() => expect(screen.queryByTestId(question)).toBeNull());
    expect((await field()).value).toBe("org-b");
  });

  it("moved elsewhere meanwhile, it asks again with the organization that has it now", async () => {
    server[`POST ${map}`] = () => { contoso = "org-gone"; return json({ error: "gateway" }, 502); };
    render(<Card />);
    await choose("org-b");
    fireEvent.click(await screen.findByTestId(`${question}-confirm`));
    await waitFor(() => expect(screen.getByTestId(question)).toHaveTextContent("mapped to Former customer"));
    expect(within(screen.getByTestId(question)).getByRole("alert")).toHaveTextContent("The organization of Contoso was changed meanwhile.");
    expect(sent("POST", map)).toHaveLength(1);
  });

  it("moved by a colleague before it is confirmed, it sends nothing and asks with the organization that has it now", async () => {
    render(<Card />);
    await choose("org-b");
    await screen.findByTestId(question);
    contoso = "org-gone";
    fireEvent.click(screen.getByTestId(`${question}-confirm`));
    await waitFor(() => expect(screen.getByTestId(question)).toHaveTextContent("mapped to Former customer"));
    expect(within(screen.getByTestId(question)).getByRole("alert")).toHaveTextContent("was changed meanwhile");
    expect(sent("POST", map)).toHaveLength(0);
  });

  it("mapped by a colleague meanwhile, a first mapping asks too", async () => {
    contoso = null;
    render(<Card />);
    await field();
    contoso = "org-a";
    await choose("org-b");
    expect(await screen.findByTestId(question)).toHaveTextContent("mapped to Acme");
    expect(sent("POST", map)).toHaveLength(0);
  });

  it("sends nothing while the list cannot be read", async () => {
    render(<Card />);
    await choose("org-b");
    await screen.findByTestId(question);
    server[list] = () => json({ error: "busy" }, 500);
    fireEvent.click(screen.getByTestId(`${question}-confirm`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: expect.stringContaining("Contoso was not changed") })));
    expect(sent("POST", map)).toHaveLength(0);
  });

  it("says so when the organizations to choose from cannot be read, and Retry reads them", async () => {
    const good = server["GET /orgs/organizations"]!;
    server["GET /orgs/organizations"] = () => json({ error: "busy" }, 500);
    render(<Card />);
    const notice = await screen.findByText("The organizations to choose from could not be loaded.");
    server["GET /orgs/organizations"] = good;
    fireEvent.click(within(notice.parentElement!).getByRole("button", { name: "Retry" }));
    await waitFor(async () => expect(within(await field()).getByRole("option", { name: "Borealis" })).toBeInTheDocument());
    expect(screen.queryByText("The organizations to choose from could not be loaded.")).toBeNull();
  });

  it("a list that cannot be read is not an empty one, and Retry reads it", async () => {
    const good = server[list]!;
    server[list] = () => json({ error: "busy" }, 500);
    render(<Card />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText(/No .*(discovered|companies) yet/i)).toBeNull();
    server[list] = good;
    fireEvent.click(retry);
    expect((await field()).value).toBe("org-a");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

it("Huntress: the Unmap button asks too", async () => {
  render(<HuntressIntegration />);
  fireEvent.click(await screen.findByRole("button", { name: "Unmap" }));
  expect(await screen.findByTestId("huntress-org-move")).toHaveTextContent("Remove the mapping of Contoso?");
  expect(sent("POST", "/huntress/organizations/map")).toHaveLength(0);
});

const connected = { provider: "quickbooks", status: "connected", pushMode: "manual", pullPayments: false, pushPayments: false, connectedAt: stamp };
const Accounting = () => <AccountingConnectionPanel provider="quickbooks" />;
const CARDS: Array<{ vendor: string; Card: ComponentType; read: string; error: string; offers: RegExp; good: () => unknown; shown: string }> = [
  { vendor: "Huntress", Card: HuntressIntegration, read: "GET /huntress/integration", error: "huntress-load-error", offers: /Save & Connect|Update/, good: () => ({ data: huntress }), shown: "huntress-disconnect" },
  { vendor: "SentinelOne", Card: SecurityIntegration, read: "GET /s1/integration", error: "s1-load-error", offers: /Save & Connect|Update/, good: () => ({ data: sentinel }), shown: "s1-disconnect" },
  { vendor: "Pax8", Card: Pax8Integration, read: "GET /pax8/integration", error: "pax8-load-error", offers: /Connect Pax8|Update/, good: () => ({ data: pax8 }), shown: "pax8-disconnect" },
  { vendor: "QuickBooks", Card: Accounting, read: "GET /accounting/quickbooks", error: "quickbooks-load-error", offers: /^Connect/, good: () => connected, shown: "quickbooks-status-connected" },
  { vendor: "UniFi", Card: UnifiIntegration, read: "GET /unifi", error: "unifi-load-error", offers: /Connect/, good: () => ({ connected: true, status: "connected", connectionType: "cloud", keys: [] }), shown: "unifi-status-connected" },
  { vendor: "EDR providers", Card: EdrProvidersIntegration, read: "GET /edr/connections", error: "edr-providers-error", offers: /Add connection/, good: () => ({ data: [] }), shown: "edr-providers-empty" },
];

describe.each(CARDS)("$vendor: a failed read is not a missing connection", ({ Card, read, error, offers, good, shown }) => {
  beforeEach(() => { server["GET /edr/providers"] = () => json({ data: [] }); });

  it("says that it could not be read, offers Retry and nothing to connect", async () => {
    server[read] = () => json({ error: "busy" }, 500);
    render(<Card />);
    const box = await screen.findByTestId(error);
    expect(within(box).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: offers })).toBeNull();
    expect(screen.queryByText(/^(Not connected|Not configured|Inactive)$/)).toBeNull();
    expect(screen.queryByText(/isn't connected yet/)).toBeNull();
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);

    server[read] = () => json(good());
    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId(shown)).toBeInTheDocument();
    expect(screen.queryByTestId(error)).toBeNull();
  });
});

describe("disconnected, and the read after it fails", () => {
  it.each([
    ["Huntress", HuntressIntegration, "GET /huntress/integration", "DELETE /huntress/integration", "huntress"],
    ["SentinelOne", SecurityIntegration, "GET /s1/integration", "DELETE /s1/integration", "s1"],
    ["UniFi", UnifiIntegration, "GET /unifi", "POST /unifi/disconnect", "unifi"],
  ] as const)("%s is not shown as connected, and Retry is there", async (_vendor, Card, read, disconnect, id) => {
    server["GET /unifi"] = () => json({ connected: true, status: "connected", connectionType: "cloud", keys: [] });
    server[disconnect] = () => {
      // As a network answer does, it arrives after the card was drawn.
      server[read] = () => new Promise((resolve) => setTimeout(() => resolve(json({ error: "busy" }, 500))));
      return json({ success: true });
    };
    render(<Card />);
    fireEvent.click(await screen.findByTestId(`${id}-disconnect`));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /Disconnect/ }));
    // The card itself: on a connected one other parts can have a Retry too.
    const notice = await screen.findByTestId(id === "unifi" ? "unifi-load-error" : `${id}-refresh-failed`);
    expect(within(notice).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByTestId(`${id}-disconnect`)).toBeNull();
    expect(screen.queryByTestId(`${id}-status-connected`)).toBeNull();
  });
});

describe("no connection has one name", () => {
  it.each([
    ["Huntress", HuntressIntegration, "GET /huntress/integration", { data: null }],
    ["SentinelOne", SecurityIntegration, "GET /s1/integration", { data: null }],
    ["Pax8", Pax8Integration, "GET /pax8/integration", { data: null }],
    ["QuickBooks", Accounting, "GET /accounting/quickbooks", { provider: "quickbooks", status: "disconnected" }],
    ["UniFi", UnifiIntegration, "GET /unifi", { status: "disconnected" }],
  ] as const)("%s says Not connected", async (_vendor, Card, read, body) => {
    server[read] = () => json(body);
    render(<Card />);
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
  });
});

const TYPED = [
  { vendor: "Huntress", Card: HuntressIntegration, read: "GET /huntress/integration", key: () => screen.getByPlaceholderText("hk_************"), save: /^Update$/, warning: "huntress-refresh-failed" },
  { vendor: "SentinelOne", Card: SecurityIntegration, read: "GET /s1/integration", key: () => screen.getByTestId("s1-api-token"), save: /^Update$/, warning: "s1-refresh-failed" },
] as const;

describe.each(TYPED)("$vendor: reading again", ({ Card, read, save, warning }) => {
  const name = () => (Card === HuntressIntegration ? screen.getByLabelText("Name") : screen.getByTestId("s1-name")) as HTMLInputElement;

  it("keeps the card with a notice when the read after a save fails, and Retry ends it", async () => {
    render(<Card />);
    await screen.findByText("Partner connection");
    fireEvent.change(name(), { target: { value: "Renamed" } });
    const good = server[read]!;
    server[read] = () => json({ error: "busy" }, 500);
    fireEvent.click(screen.getByRole("button", { name: save }));
    const notice = await screen.findByTestId(warning);
    expect(name()).toHaveValue("Renamed");
    expect(screen.queryByText("Not connected")).toBeNull();

    server[read] = good;
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByTestId(warning)).toBeNull());
    expect(name()).toHaveValue("Renamed");
  });
});

it("Huntress: after the first save, a failed read does not show the form to connect", async () => {
  const reads = server["GET /huntress/integration"]!;
  huntress = null;
  render(<HuntressIntegration />);
  await screen.findByText("Not connected");
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
  fireEvent.change(screen.getByPlaceholderText("hk_..."), { target: { value: "k" } });
  fireEvent.change(screen.getByPlaceholderText("hs_..."), { target: { value: "s" } });
  server["GET /huntress/integration"] = () => json({ error: "busy" }, 500);
  fireEvent.click(screen.getByRole("button", { name: /Save & Connect/ }));
  expect(await screen.findByTestId("huntress-load-error")).toBeInTheDocument();
  expect(screen.queryByText("Not connected")).toBeNull();
  server["GET /huntress/integration"] = reads;
});

describe("Huntress numbers", () => {
  it("are for all organizations on the partner tab, and the card says so", async () => {
    render(<HuntressIntegration />);
    expect(await screen.findByTestId("huntress-coverage-scope")).toHaveTextContent("Numbers for all organizations");
    expect(fetchWithAuth).toHaveBeenCalledWith("/huntress/status", { orgIdOverride: null });
    expect(fetchWithAuth).toHaveBeenCalledWith("/huntress/incidents?limit=5", { orgIdOverride: null });
  });

  it("another organization in the header reads nothing again and keeps what was typed", async () => {
    render(<HuntressIntegration />);
    await screen.findByText("Partner connection");
    fireEvent.change(screen.getByPlaceholderText("hk_************"), { target: { value: "typed-key" } });
    const before = fetchWithAuth.mock.calls.length;
    await act(async () => useOrgStore.setState({ currentOrgId: "org-b" }));
    expect(fetchWithAuth.mock.calls).toHaveLength(before);
    expect(screen.getByPlaceholderText("hk_************")).toHaveValue("typed-key");
  });

  it("a key typed during a sync stays when the sync ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      server["POST /huntress/sync"] = () => json({ queued: true });
      render(<HuntressIntegration />);
      await screen.findByText("Partner connection");
      fireEvent.click(screen.getByRole("button", { name: /Sync now/i }));
      fireEvent.change(screen.getByPlaceholderText("hk_************"), { target: { value: "typed-key" } });
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Typed name" } });
      huntress = { ...huntress, updatedAt: "2026-06-19T12:00:00.000Z", lastSyncAgents: 12 };
      await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
      expect((await screen.findAllByText(/Synced 12 agents/)).length).toBeGreaterThan(0);
      expect(screen.getByPlaceholderText("hk_************")).toHaveValue("typed-key");
      expect(screen.getByLabelText("Name")).toHaveValue("Typed name");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an organization user is not shown an error for numbers only the partner has", async () => {
    jwt.claims = ORG_USER;
    signIn("organizations:read");
    server["GET /huntress/status"] = () => json({ error: "Forbidden" }, 403);
    server["GET /huntress/incidents"] = () => json({ error: "Forbidden" }, 403);
    render(<HuntressIntegration />);
    await screen.findByText("Sync status");
    expect(sent("GET", "/huntress/status")).toHaveLength(0);
    expect(sent("GET", "/huntress/incidents")).toHaveLength(0);
    expect(screen.queryByText(/could not be fully loaded/)).toBeNull();
    expect(screen.queryByText("Coverage")).toBeNull();
  });

  it("an organization user who may read devices sees the incidents", async () => {
    jwt.claims = ORG_USER;
    signIn("devices:read");
    server["GET /huntress/incidents"] = () => json({ data: [{ id: "i-1", title: "Foothold", severity: "high", status: "sent", reportedAt: stamp }] });
    render(<HuntressIntegration />);
    expect(await screen.findByText("Foothold")).toBeInTheDocument();
  });

  it("an organization that is not mapped reads so, not that Huntress is not connected", async () => {
    jwt.claims = ORG_USER;
    server["GET /huntress/integration"] = () => json({ data: null, mapped: false });
    render(<HuntressIntegration />);
    expect(await screen.findByText(/not mapped to a Huntress organization yet/)).toBeInTheDocument();
    expect(screen.queryByText(/isn't connected yet/)).toBeNull();
  });
});

it("Huntress: a late answer does not replace the numbers read after it", async () => {
  render(<HuntressIntegration />);
  await screen.findByTestId("huntress-coverage-scope");
  const total = (n: number) => json({ coverage: { ...counts, totalAgents: n }, incidents: null });
  let answerLate!: (res: Response) => void;
  server["GET /huntress/status"] = () => new Promise<Response>((resolve) => { answerLate = resolve; });
  fireEvent.click(screen.getByRole("button", { name: /^Update$/ }));
  await waitFor(() => expect(answerLate).toBeDefined());
  server["GET /huntress/status"] = () => total(222);
  contoso = "org-a";
  fireEvent.click(screen.getByRole("button", { name: "Unmap" }));
  fireEvent.click(await screen.findByTestId("huntress-org-move-confirm"));
  expect(await screen.findByText("222")).toBeInTheDocument();
  await act(async () => answerLate(total(111)));
  expect(screen.queryByText("111")).toBeNull();
  expect(screen.getByText("222")).toBeInTheDocument();
});

it("SentinelOne: numbers that cannot be read are said, with Retry", async () => {
  const good = server["GET /s1/status"]!;
  server["GET /s1/status"] = () => json({ error: "busy" }, 500);
  render(<SecurityIntegration />);
  const notice = await screen.findByTestId("s1-status-failed");
  server["GET /s1/status"] = good;
  fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByTestId("s1-status-failed")).toBeNull());
});

it("Pax8: a name typed during a sync stays when the sync ends", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    server["POST /pax8/sync"] = () => json({ queued: true });
    render(<Pax8Integration />);
    fireEvent.click(await screen.findByTestId("pax8-sync"));
    fireEvent.change(screen.getByTestId("pax8-name"), { target: { value: "Typed name" } });
    pax8 = { ...pax8, updatedAt: "2026-06-19T12:00:00.000Z", lastSyncAt: "2026-06-19T12:00:00.000Z" };
    const before = sent("GET", "/pax8/companies").length;
    for (let i = 0; i < 8; i++) await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(sent("GET", "/pax8/companies").length).toBeGreaterThan(before);
    expect(screen.getByTestId("pax8-name")).toHaveValue("Typed name");
  } finally {
    vi.useRealTimers();
  }
});

it("Pax8: a missing second factor is a hint, and the card stays", async () => {
  server["POST /pax8/sync"] = () => json({ error: "MFA required" }, 403);
  render(<Pax8Integration />);
  fireEvent.click(await screen.findByTestId("pax8-sync"));
  expect(await screen.findByTestId("pax8-mfa-hint")).toHaveTextContent("requires MFA");
  expect(screen.queryByTestId("pax8-load-error")).toBeNull();
  expect(screen.getByTestId("pax8-status-connected")).toBeInTheDocument();
});

it("EDR providers: a failed read again keeps the list and the typed form", async () => {
  server["GET /edr/providers"] = () => json({ data: [{ key: "v", label: "Vendor", credentialFields: [{ name: "apiKey", label: "API key", secret: true, required: true }], baseUrlPolicy: null, capabilities: {} }] });
  server["GET /edr/connections"] = () => json({ data: [] });
  server["POST /edr/connections"] = () => json({ success: true, data: {} });
  render(<EdrProvidersIntegration />);
  fireEvent.click(await screen.findByTestId("edr-providers-add"));
  fireEvent.change(await screen.findByTestId("edr-add-name"), { target: { value: "Second" } });
  fireEvent.change(screen.getByTestId("edr-add-cred-apiKey"), { target: { value: "k" } });
  server["GET /edr/connections"] = () => json({ error: "busy" }, 500);
  fireEvent.click(screen.getByTestId("edr-add-submit"));
  const notice = await screen.findByTestId("edr-providers-error");
  // The connection was made, so "none yet" would be untrue.
  expect(screen.queryByTestId("edr-providers-empty")).toBeNull();
  expect(screen.queryByTestId("edr-providers-add")).toBeNull();
  expect(within(notice).getByRole("button", { name: "Retry" })).toBeInTheDocument();
});
