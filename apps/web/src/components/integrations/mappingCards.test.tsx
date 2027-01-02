/**
 * The mapping lists of Huntress and SentinelOne on a phone and in a narrow
 * window: a card for each row with the same choice, and a table that takes the
 * width it gets. jsdom has no layout; the widths were measured in a browser.
 */
import "@/lib/i18n";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

import HuntressIntegration from "./HuntressIntegration";
import SecurityIntegration from "./SecurityIntegration";

const json = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body }) as unknown as Response;
const connection = { id: "i-1", partnerId: "p-1", name: "Connection", isActive: true, lastSyncStatus: "success", lastSyncAt: null, lastSyncError: null };
const mapped = (row: number) => (row === 1 ? { mappedOrgId: "o-1", mappedOrgName: "Contoso" } : { mappedOrgId: null, mappedOrgName: null });

const VENDORS = [
  {
    vendor: "Huntress", Card: HuntressIntegration, prefix: "huntress-org", map: "/huntress/organizations/map", fields: ["Agents", "Incidents", "Status"],
    answers: {
      "/huntress/integration": { data: { ...connection, accountId: null, apiBaseUrl: "https://api.example.com", hasWebhookSecret: false } },
      "/huntress/status": { coverage: { totalAgents: 0, mappedAgents: 0, unmappedAgents: 0, offlineAgents: 0 }, incidents: { open: 0, bySeverity: [], byStatus: [] } },
      "/huntress/organizations": { data: [1, 2].map((n) => ({ huntressOrgId: `v-${n}`, huntressOrgName: `Vendor ${n}`, huntressOrgKey: null, agentsCount: 40 + n, incidentsCount: n, ...mapped(n) })) },
    } as Record<string, unknown>,
  },
  {
    vendor: "SentinelOne", Card: SecurityIntegration, prefix: "s1-site", map: "/s1/organizations/map", fields: ["Agents", "Status"],
    answers: {
      "/s1/integration": { data: { ...connection, managementUrl: "https://console.example.com" } },
      "/s1/status": { mapped: true, summary: null },
      "/s1/sites": { integrationId: "i-1", data: [1, 2].map((n) => ({ s1SiteId: `v-${n}`, s1SiteName: `Vendor ${n}`, agentsCount: 40 + n, provisional: n === 2, ...mapped(n) })) },
    } as Record<string, unknown>,
  },
];

describe.each(VENDORS)("$vendor: a row of the mapping as a card", ({ Card, prefix, map, fields, answers }) => {
  const card = (n: number) => within(screen.getByTestId(`${prefix}-card-v-${n}`));
  const open = async () => {
    render(<Card />);
    await screen.findByTestId(`${prefix}-card-v-1`);
  };
  beforeEach(() => {
    h.fetchWithAuth.mockReset();
    h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method) return json({ data: {} });
      if (url.startsWith("/orgs/organizations")) return json({ data: [{ id: "o-1", name: "Contoso" }, { id: "o-2", name: "Fabrikam" }] });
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
});
