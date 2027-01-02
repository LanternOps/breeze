import "@/lib/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What was typed on Integrations is asked about before it is lost; the cards are the real ones. */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  fetchAndApplyPreferences: vi.fn(),
  waitForPendingRefresh: vi.fn(),
}));
vi.mock("@/lib/authScope", async (importOriginal) => {
  const claims = { scope: "partner", orgId: null, partnerId: "p-1" };
  return {
    ...(await importOriginal<typeof import("@/lib/authScope")>()),
    useJwtClaims: () => ({ status: "resolved", claims }),
    getJwtClaims: () => claims,
  };
});
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/navigation")>()),
  navigateTo,
}));

import { applyOrgSwitch } from "../../lib/orgSwitch";
import { asksBeforeLeaving } from "../settings/unsavedFormsFixture";
import { useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { giveTabsRoom } from "../../testUtils/tabWidths";
import IntegrationsPage from "./IntegrationsPage";
import { answerFrom, json, typedServer } from "./typedFixture";

giveTabsRoom();
let server: ReturnType<typeof typedServer>;

/** Hash changes are reported later; the next test must not get them. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const open = async (hash: string) => {
  window.history.pushState({ index: 1 }, "", `/integrations${hash}`);
  render(<IntegrationsPage />);
  await settle();
};
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const entry = (name: string) => within(screen.getByTestId("integrations-nav")).getByRole("link", { name });
const question = () => screen.queryByTestId("settings-discard-dialog");
const cancel = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(question()).toBeNull());
};
const discard = async () => {
  fireEvent.click(await screen.findByTestId("settings-discard-confirm"));
  await settle();
};

beforeEach(() => {
  useAuthStore.setState({ user: { id: "u-1", canManagePartnerWide: true, permissions: [{ resource: "*", action: "*" }] } as never });
  useOrgStore.setState({ currentOrgId: "org-a", allOrgs: false, organizations: [{ id: "org-a", name: "Acme" }, { id: "org-b", name: "Borealis" }] as never });
  server = typedServer();
  answerFrom(fetchWithAuth, () => server);
  navigateTo.mockReset().mockResolvedValue("soft");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  cleanup();
  await settle();
  useAuthStore.setState({ user: null });
  vi.restoreAllMocks();
});

describe("text that was typed on Integrations", () => {
  it("another entry asks first; refused, the text, the address and the entry stay", async () => {
    await open("#sentinelone");
    type("s1-api-token", "typed-secret");
    fireEvent.click(entry("Huntress"));
    expect(question()).toHaveTextContent("Discard unsaved changes?");
    expect(question()).not.toHaveTextContent("typed-secret");
    expect(window.location.hash).toBe("#sentinelone");
    await cancel();
    expect(screen.getByTestId("s1-api-token")).toHaveValue("typed-secret");
    expect(entry("SentinelOne")).toHaveAttribute("aria-current", "page");
  });

  it("confirmed, the other entry opens, asked once, and nothing is held any more", async () => {
    await open("#sentinelone");
    type("s1-management-url", "https://s2.example.com");
    fireEvent.click(entry("Huntress"));
    await discard();
    expect(screen.getByText("Huntress Integration")).toBeInTheDocument();
    expect(window.location.hash).toBe("#huntress");
    expect(question()).toBeNull();
    expect(asksBeforeLeaving()).toBe(false);
  });

  it("the list of entries on a small screen asks too, and goes back to the open entry", async () => {
    await open("#sentinelone");
    type("s1-api-token", "typed-secret");
    fireEvent.change(screen.getByTestId("integrations-nav-select"), { target: { value: "stripe" } });
    await cancel();
    expect(screen.getByTestId("integrations-nav-select")).toHaveValue("sentinelone");
  });

  it("the open entry again asks nothing and keeps the text", async () => {
    await open("#sentinelone");
    type("s1-api-token", "typed-secret");
    fireEvent.click(entry("SentinelOne"));
    await settle();
    expect(question()).toBeNull();
    expect(screen.getByTestId("s1-api-token")).toHaveValue("typed-secret");
  });

  it("Back asks; refused it stays, confirmed it goes where Back leads", async () => {
    await open("#stripe");
    fireEvent.click(entry("SentinelOne"));
    await settle();
    type("s1-api-token", "typed-secret");
    act(() => { window.history.back(); });
    await cancel();
    expect(window.location.hash).toBe("#sentinelone");
    expect(screen.getByTestId("s1-api-token")).toHaveValue("typed-secret");
    act(() => { window.history.back(); });
    await discard();
    await waitFor(() => expect(screen.getByTestId("stripe-connect-card")).toBeInTheDocument());
    expect(window.location.hash).toBe("#stripe");
    expect(question()).toBeNull();
  });

  it("the address of a group that shows the open entry asks nothing", async () => {
    await open("#huntress");
    fireEvent.change(screen.getByLabelText(/Account ID/), { target: { value: "acc-2" } });
    act(() => { window.location.hash = "#security"; });
    await settle();
    expect(question()).toBeNull();
    expect(screen.getByLabelText(/Account ID/)).toHaveValue("acc-2");
  });

  it("a switch of the organization asks; refused, the organization stays", async () => {
    await open("#google");
    const field = document.querySelector<HTMLInputElement>('input[type="email"]')!;
    fireEvent.change(field, { target: { value: "root@example.com" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(() => applyOrgSwitch("org-b", "Switched"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(useOrgStore.getState().currentOrgId).toBe("org-a");
    expect(navigateTo).not.toHaveBeenCalled();
    expect(field).toHaveValue("root@example.com");

    fireEvent.change(field, { target: { value: "admin@example.com" } });
    await act(() => applyOrgSwitch("org-b", "Switched"));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(useOrgStore.getState().currentOrgId).toBe("org-b");
  });

  it("leaving the page asks, until the form was put back", async () => {
    await open("#sentinelone");
    expect(asksBeforeLeaving()).toBe(false);
    type("s1-management-url", "https://s2.example.com");
    expect(asksBeforeLeaving()).toBe(true);
    type("s1-management-url", "https://s1.example.com");
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.click(entry("Huntress"));
    expect(question()).toBeNull();
  });

  it("a saved form asks nothing, a refused save does", async () => {
    await open("#sentinelone");
    const worked = server["POST /s1/integration"]!;
    server["POST /s1/integration"] = () => json({ error: "No" }, 400);
    type("s1-api-token", "typed-secret");
    fireEvent.click(screen.getByTestId("s1-save"));
    await settle();
    fireEvent.click(entry("Huntress"));
    await cancel();
    server["POST /s1/integration"] = worked;
    fireEvent.click(screen.getByTestId("s1-save"));
    await settle();
    fireEvent.click(entry("Huntress"));
    expect(question()).toBeNull();
    await settle();
    expect(screen.getByText("Huntress Integration")).toBeInTheDocument();
  });

  it("an organization chosen for a mapping and not saved asks before another entry", async () => {
    server["GET /s1/sites"] = () => json({ integrationId: "s-1", data: [{ s1SiteId: "v-1", s1SiteName: "Contoso", agentsCount: 3, mappedOrgId: null, mappedOrgName: null, provisional: false }] });
    server["GET /orgs/organizations"] = () => json({ data: [{ id: "org-a", name: "Acme" }] });
    await open("#sentinelone");
    fireEvent.change(screen.getAllByRole("combobox", { name: /Contoso/ })[0]!, { target: { value: "org-a" } });
    fireEvent.click(entry("Huntress"));
    expect(question()).toBeInTheDocument();
  });
});

describe("the addresses inside one entry", () => {
  it("accounting: the lists and the bare address of the open provider ask nothing, another provider does", async () => {
    await open("#quickbooks");
    type("autopay-accounting-fee-ref", "fee-two");
    for (const hash of ["#quickbooks-items", "#quickbooks-items&items.q=a", "#accounting"]) {
      act(() => { window.location.hash = hash; });
      await settle();
      expect(question()).toBeNull();
      expect(screen.getByTestId("autopay-accounting-fee-ref")).toHaveValue("fee-two");
    }
    act(() => { window.location.hash = "#xero"; });
    await cancel();
    expect(window.location.hash).toBe("#accounting");
    expect(screen.getByTestId("autopay-accounting-fee-ref")).toHaveValue("fee-two");
  });

  it("the card of another accounting provider asks first", async () => {
    server["GET /accounting/providers"] = () => json({
      data: [{ id: "quickbooks", displayName: "QuickBooks", configured: true }, { id: "xero", displayName: "Xero", configured: true }],
      activeConnection: null,
    });
    await open("#quickbooks");
    type("autopay-accounting-fee-ref", "fee-two");
    fireEvent.click(screen.getByTestId("accounting-provider-card-xero"));
    await cancel();
    expect(screen.getByTestId("accounting-provider-card-quickbooks")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("accounting-provider-card-xero"));
    await discard();
    expect(screen.getByTestId("accounting-provider-card-xero")).toHaveAttribute("aria-pressed", "true");
    expect(window.location.hash).toBe("#xero");
  });

  it.each(["#m365/customer-graph-read/active", "#m365/customer-graph-actions/active", "#m365-reconsent-org-a"])(
    "the way back from Microsoft 365 (%s) asks nothing", async (hash) => {
      await open("#m365");
      fireEvent.change(document.querySelector<HTMLInputElement>('input[type="password"]')!, { target: { value: "typed-secret" } });
      act(() => { window.location.hash = hash; });
      await settle();
      expect(question()).toBeNull();
      expect(document.querySelector<HTMLInputElement>('input[type="password"]')).toHaveValue("typed-secret");
    });

  it("the way back from an accounting provider asks nothing and opens its panel", async () => {
    window.history.pushState({ index: 1 }, "", "/integrations?accounting=quickbooks&connected=1#accounting");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<IntegrationsPage />);
    await settle();
    expect(screen.getByTestId("quickbooks-panel")).toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(question()).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });
});
