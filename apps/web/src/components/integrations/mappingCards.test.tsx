/**
 * The mapping lists of Huntress and SentinelOne on a phone and in a narrow
 * window: a card for each row with the same choice, and a table that takes the
 * width it gets. jsdom has no layout; the widths were measured in a browser.
 */
import "@/lib/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: h.fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
vi.mock("../../lib/permissions", () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock("../settings/PermissionFieldset", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings/PermissionFieldset")>()),
  useMayChange: () => true,
}));
vi.mock("../../lib/authScope", () => {
  const claims = { scope: "partner", orgId: null, partnerId: "p-1" };
  return { getJwtClaims: () => claims, useJwtClaims: () => ({ status: "resolved", claims }), loginPathWithNext: () => "/login" };
});
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

import { showToast } from "../shared/Toast";
import { held } from "../../testUtils/waitingButton";
import HuntressIntegration from "./HuntressIntegration";
import SecurityIntegration from "./SecurityIntegration";

const json = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body }) as unknown as Response;
const connection = { id: "i-1", partnerId: "p-1", name: "Connection", isActive: true, lastSyncStatus: "success", lastSyncAt: null, lastSyncError: null };
const mapped = (row: number) => (row === 1 ? { mappedOrgId: "o-1", mappedOrgName: "Contoso" } : { mappedOrgId: null, mappedOrgName: null });

const VENDORS = [
  {
    vendor: "Huntress", Card: HuntressIntegration, prefix: "huntress-org", said: "huntress-mapping-said", above: "huntress-mapping-error", map: "/huntress/organizations/map", fields: ["Agents", "Incidents", "Status"],
    answers: {
      "/huntress/integration": { data: { ...connection, accountId: null, apiBaseUrl: "https://api.example.com", hasWebhookSecret: false } },
      "/huntress/status": { coverage: { totalAgents: 0, mappedAgents: 0, unmappedAgents: 0, offlineAgents: 0 }, incidents: { open: 0, bySeverity: [], byStatus: [] } },
      "/huntress/organizations": { data: [1, 2].map((n) => ({ huntressOrgId: `v-${n}`, huntressOrgName: `Vendor ${n}`, huntressOrgKey: null, agentsCount: 40 + n, incidentsCount: n, ...mapped(n) })) },
    } as Record<string, unknown>,
  },
  {
    vendor: "SentinelOne", Card: SecurityIntegration, prefix: "s1-site", said: "s1-mapping-said", above: "s1-mapping-error", map: "/s1/organizations/map", fields: ["Agents", "Status"],
    answers: {
      "/s1/integration": { data: { ...connection, managementUrl: "https://console.example.com" } },
      "/s1/status": { mapped: true, summary: null },
      "/s1/sites": { integrationId: "i-1", data: [1, 2].map((n) => ({ s1SiteId: `v-${n}`, s1SiteName: `Vendor ${n}`, agentsCount: 40 + n, provisional: n === 2, ...mapped(n) })) },
    } as Record<string, unknown>,
  },
];

describe.each(VENDORS)("$vendor: a row of the mapping as a card", ({ Card, prefix, said, above, map, fields, answers }) => {
  const card = (n: number) => within(screen.getByTestId(`${prefix}-card-v-${n}`));
  const open = async () => {
    render(<Card />);
    await screen.findByTestId(`${prefix}-card-v-1`);
  };
  /** The change of the mapping is refused when the test says so. */
  const refusedLater = () => {
    const waiting = held<Response>();
    const base = h.fetchWithAuth.getMockImplementation()!;
    h.fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (url === map ? waiting.promise : base(url, init)));
    return () => act(async () => waiting.answer({ ...json({ error: "Not allowed here" }), ok: false, status: 409 } as Response));
  };
  const mapSecond = async () => {
    await waitFor(() => expect(card(2).getByText("Fabrikam")).toBeInTheDocument());
    fireEvent.change(card(2).getByRole("combobox"), { target: { value: "o-2" } });
    fireEvent.click(card(2).getByRole("button", { name: /^save/i }));
    await waitFor(() => expect(h.fetchWithAuth).toHaveBeenCalledWith(map, expect.anything()));
  };
  beforeEach(() => {
    vi.mocked(showToast).mockClear();
    h.fetchWithAuth.mockReset();
    h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method) return json({ data: {} });
      if (url.startsWith("/orgs/organizations")) return json({ data: [{ id: "o-1", name: "Contoso" }, { id: "o-2", name: "Fabrikam" }, { id: "o-3", name: "Globex" }] });
      return json(answers[url] ?? { data: [] });
    });
  });

  it("holds the name, each count, the organization and the status, and can take the focus", async () => {
    await open();
    expect(screen.getByTestId(`${prefix}-card-v-1`).querySelector('[data-focus-row="v-1"]')).not.toBeNull();
    expect(card(1).getByText("Vendor 1")).toBeInTheDocument();
    expect(card(1).getByText("41")).toBeInTheDocument();
    for (const label of [...fields, "Breeze organization"]) expect(card(1).getByText(label)).toBeInTheDocument();
    await waitFor(() => expect(card(1).getByRole("combobox", { name: "Breeze organization of Vendor 1" })).toHaveDisplayValue("Contoso"));
    expect(card(1).getByRole("img", { name: "Mapped" })).toBeInTheDocument();
    expect(card(2).getByRole("img", { name: "Unmapped" })).toBeInTheDocument();
  });

  it("says the same status in the table", async () => {
    await open();
    expect(within(screen.getByRole("table")).getAllByRole("img").map((sign) => sign.getAttribute("aria-label"))).toEqual(["Mapped", "Unmapped"]);
  });

  it("saves the choice made in the card, once", async () => {
    await open();
    await waitFor(() => expect(card(2).getByText("Fabrikam")).toBeInTheDocument());
    fireEvent.change(card(2).getByRole("combobox"), { target: { value: "o-2" } });
    const save = card(2).getByRole("button", { name: /save/i });
    fireEvent.click(save);
    fireEvent.click(save);
    const sent = () => h.fetchWithAuth.mock.calls.filter(([url]) => url === map);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(JSON.parse(sent()[0]![1].body)).toMatchObject({ orgId: "o-2" });
  });

  it("is ordered without the headers of the table", async () => {
    await open();
    const order = () => screen.getAllByTestId(new RegExp(`^${prefix}-card-v-`)).map((at) => at.getAttribute("data-testid")!.slice(-1));
    expect(order()).toEqual(["1", "2"]);
    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "agents:desc" } });
    expect(order()).toEqual(["2", "1"]);
  });

  it("says a refused mapping once, in its row, and keeps what was chosen", async () => {
    const refuse = refusedLater();
    await open();
    await mapSecond();
    await refuse();
    // The same row is drawn in the table and as a card; a browser shows one of them.
    expect(within(screen.getByRole("table")).getByText("Not allowed here")).toBeInTheDocument();
    expect(card(2).getByText("Not allowed here")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(card(2).getByRole("combobox")).toHaveValue("o-2");
    expect(showToast).not.toHaveBeenCalled();
  });

  it("says it only while the refused organization is the choice", async () => {
    const refuse = refusedLater();
    await open();
    await mapSecond();
    await refuse();
    fireEvent.change(card(2).getByRole("combobox"), { target: { value: "o-3" } });
    expect(screen.queryByText(/Not allowed here/)).toBeNull();
    fireEvent.change(card(2).getByRole("combobox"), { target: { value: "o-2" } });
    expect(card(2).getByText("Not allowed here")).toBeInTheDocument();
    fireEvent.click(card(2).getByRole("button", { name: /^discard/i }));
    expect(screen.queryByText(/Not allowed here/)).toBeNull();
  });

  it("is read out once: another order, a search or page draws it again and says nothing", async () => {
    const refuse = refusedLater();
    await open();
    const region = screen.getByTestId(said);
    expect(region).toHaveAttribute("role", "status");
    expect(region).toBeEmptyDOMElement();
    await mapSecond();
    await refuse();
    expect(region).toHaveTextContent("Vendor 2: Not allowed here");
    const changes: MutationRecord[] = [];
    const watch = new MutationObserver((records) => changes.push(...records));
    watch.observe(region, { childList: true, characterData: true, subtree: true });
    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "agents:desc" } });
    await act(async () => {});
    watch.disconnect();
    expect(changes).toHaveLength(0);
    expect(screen.getByTestId(said)).toBe(region);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stands in its row while the question is about another one", async () => {
    const refuse = refusedLater();
    await open();
    await mapSecond();
    fireEvent.change(card(1).getByRole("combobox"), { target: { value: "o-2" } });
    fireEvent.click(card(1).getByRole("button", { name: /^save/i }));
    expect(await screen.findByTestId(`${prefix}-move`)).toBeInTheDocument();
    await refuse();
    expect(card(2).getByText("Not allowed here")).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalled();
  });

  it("says it above the list when another order or page has taken the row away, and no more once it is saved", async () => {
    const all = Array.from({ length: 60 }, (_, n) => `v-${n + 1}`);
    const base = h.fetchWithAuth.getMockImplementation()!;
    h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      const res = await base(url, init);
      if (url !== "/huntress/organizations" && url !== "/s1/sites") return res;
      const body = await res.json();
      return json({ ...body, data: all.map((id, n) => ({ ...body.data[1], huntressOrgId: id, huntressOrgName: `Vendor ${n}`, s1SiteId: id, s1SiteName: `Vendor ${n}`, agentsCount: n })) });
    });
    const refuse = refusedLater();
    await open();
    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "agents:asc" } });
    await mapSecond();
    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "agents:desc" } });
    expect(screen.queryByTestId(`${prefix}-card-v-2`)).toBeNull();
    await refuse();
    expect(screen.getByTestId(above)).toHaveTextContent("Vendor 1: Not allowed here");
    expect(screen.queryByRole("alert")).toBeNull();
    h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url === map ? json({ data: {} }) : base(url, init)));
    fireEvent.change(screen.getByRole("combobox", { name: "Sort by" }), { target: { value: "agents:asc" } });
    expect(card(2).getByText("Not allowed here")).toBeInTheDocument();
    expect(screen.queryByTestId(above)).toBeNull();
    fireEvent.click(card(2).getByRole("button", { name: /^save/i }));
    await waitFor(() => expect(screen.queryByText(/Not allowed here/)).toBeNull());
  });

  it("says nothing of a failure when the list says that it was mapped after all", async () => {
    const base = h.fetchWithAuth.getMockImplementation()!;
    h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === map) return { ...json({ error: "Not allowed here" }), ok: false, status: 500 } as Response;
      const res = await base(url, init);
      if (url !== "/huntress/organizations" && url !== "/s1/sites") return res;
      const body = await res.json();
      const sent = h.fetchWithAuth.mock.calls.some(([path]) => path === map);
      return json({ ...body, data: body.data.map((row: object, n: number) => (sent && n === 1 ? { ...row, mappedOrgId: "o-2", mappedOrgName: "Fabrikam" } : row)) });
    });
    await open();
    await mapSecond();
    const reads = () => h.fetchWithAuth.mock.calls.filter(([path]) => path === "/huntress/organizations" || path === "/s1/sites").length;
    await waitFor(() => expect(reads()).toBeGreaterThan(1));
    await act(async () => {});
    expect(card(2).getByRole("combobox")).toHaveValue("o-2");
    expect(screen.queryByText(/Not allowed here/)).toBeNull();
  });

  it("says it as a message, and only so, over the question whether to move", async () => {
    const refuse = refusedLater();
    await open();
    await waitFor(() => expect(card(1).getByText("Fabrikam")).toBeInTheDocument());
    fireEvent.change(card(1).getByRole("combobox"), { target: { value: "o-2" } });
    fireEvent.click(card(1).getByRole("button", { name: /^save/i }));
    fireEvent.click(await screen.findByTestId(`${prefix}-move-confirm`));
    await waitFor(() => expect(h.fetchWithAuth).toHaveBeenCalledWith(map, expect.anything()));
    await refuse();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: "Vendor 1: Not allowed here" })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Not allowed here/)).toBeNull();
    expect(screen.getByTestId(`${prefix}-move`)).toBeInTheDocument();
  });

  it("says it as a message to a person who has left the panel", async () => {
    const refuse = refusedLater();
    const { unmount } = render(<Card />);
    await screen.findByTestId(`${prefix}-card-v-1`);
    await mapSecond();
    unmount();
    await refuse();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: "Vendor 2: Not allowed here" }));
  });
});
