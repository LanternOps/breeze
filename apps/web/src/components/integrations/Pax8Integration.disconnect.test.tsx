import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchWithAuth = vi.fn();
const showToast = vi.fn();
const navigateTo = vi.fn();
const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import("@/lib/scrollWithin").scrollWithinNearest>(() => true));
let permissions: Array<{ resource: string; action: string }>;

vi.mock("../../stores/auth", () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((select: (state: unknown) => unknown) => select({ user: { id: "u1", permissions } }), {
    getState: () => ({ user: { id: "u1", permissions } }),
    subscribe: () => () => undefined,
  }),
}));
// Each row is drawn twice, as a table row and as a card for a phone; these tests are about the row.
vi.mock("../shared/ResponsiveTable", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shared/ResponsiveTable")>()),
  ResponsiveTable: ({ table }: { table: React.ReactNode }) => <div>{table}</div>,
}));
vi.mock("../shared/Toast", () => ({ showToast: (...args: unknown[]) => showToast(...args) }));
vi.mock("@/lib/scrollWithin", () => ({ scrollWithinNearest }));
vi.mock("@/lib/navigation", () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
vi.mock("../../lib/authScope", () => ({
  loginPathWithNext: () => "/login",
  useJwtClaims: () => ({ status: "resolved", claims: { scope: "partner", orgId: null, partnerId: "partner-1" } }),
}));

import Pax8Integration from "./Pax8Integration";

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 300, status, statusText: "", json: async () => payload }) as unknown as Response;

const connection = {
  id: "pax8-1", partnerId: "partner-1", name: "Production Pax8", apiBaseUrl: "https://api", tokenUrl: "https://token",
  isActive: true, lastSyncAt: null, lastSyncStatus: "success", lastSyncError: null,
  hasClientId: true, hasClientSecret: true, hasWebhookSecret: false,
};
const company = (id: string, mappedOrgId: string | null, ignored = false) => ({
  pax8CompanyId: id, pax8CompanyName: id, status: "Active", mappedOrgId, mappedOrgName: mappedOrgId, ignored,
  lastSeenAt: null, updatedAt: null,
});
// Two companies of one customer, one of another, one ignored and one unmapped: two customers.
const companies = [
  company("co-1", "org-a"), company("co-2", "org-a"), company("co-3", "org-b"), company("co-4", "org-c", true), company("co-5", null),
];
const KEPT = { name: "Production Pax8", mappedOrganizations: 2, linkedSubscriptions: 3 };

/** A small server: a disconnect that works changes what the next read says. */
let server: {
  data: typeof connection | null;
  disconnected?: typeof KEPT;
  companies: () => Promise<Response>;
  disconnect: () => Promise<Response>;
};
const requests = (path: string, method = "GET") =>
  fetchWithAuth.mock.calls.filter(([url, init]) => url === path && (init?.method ?? "GET") === method);
const DISCONNECT = "/pax8/integration/disconnect";

beforeEach(() => {
  vi.clearAllMocks();
  permissions = [{ resource: "billing", action: "manage" }];
  server = {
    data: connection,
    companies: async () => json({ data: companies }),
    disconnect: async () => {
      server.data = null;
      server.disconnected = KEPT;
      return json({ success: true, changed: true });
    },
  };
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === DISCONNECT) return server.disconnect();
    if (url === "/pax8/integration" && init?.method === "POST") {
      server.data = connection;
      return json(connection, 201);
    }
    if (url === "/pax8/integration") {
      return json({ data: server.data, ...(server.data ? {} : { disconnected: server.disconnected }) });
    }
    if (url === "/pax8/companies") return server.companies();
    if (url === "/pax8/sync") return json({ queued: true });
    return json({ data: [] });
  });
});

async function openQuestion() {
  render(<Pax8Integration />);
  fireEvent.click(await screen.findByTestId("pax8-disconnect"));
  return screen.findByRole("dialog");
}
const confirm = () => fireEvent.click(screen.getByTestId("pax8-disconnect-confirm"));

describe("disconnecting Pax8 on its page", () => {
  it("asks first: what stops, what stays and how many customers are mapped", async () => {
    const dialog = await openQuestion();
    expect(dialog.textContent).toContain("Disconnect Pax8?");
    expect(dialog.textContent).toMatch(/stored credentials are deleted/);
    expect(dialog.textContent).toMatch(/no order can be sent/);
    expect(dialog.textContent).toContain("2 mapped customers");
    expect(dialog.textContent).toMatch(/orders and their history/i);
    expect(requests(DISCONNECT, "POST")).toHaveLength(0);
  });

  it("names no number when the companies could not be read", async () => {
    server.companies = async () => json({ error: "down" }, 503);
    const dialog = await openQuestion();
    expect(dialog.textContent).not.toMatch(/\d+ mapped/);
    expect(dialog.textContent).toContain("The mapping of your customers");
  });

  it("Cancel sends nothing and leaves the connection", async () => {
    const dialog = await openQuestion();
    fireEvent.click(within(dialog).getByText("Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requests(DISCONNECT, "POST")).toHaveLength(0);
    expect(screen.getByTestId("pax8-status-connected")).toBeTruthy();
  });

  it("shows the form to connect afterwards, and what was kept", async () => {
    await openQuestion();
    confirm();

    const notice = await screen.findByTestId("pax8-disconnected-notice");
    await waitFor(() => expect(notice.textContent).toContain("3 linked subscriptions"));
    expect(notice.textContent).toContain("Pax8 was disconnected");
    expect(notice.textContent).toContain("2 mapped customers");
    expect(notice.textContent).toMatch(/another Pax8 account/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Connect Pax8")).toBeTruthy();
    expect(screen.getByTestId("pax8-status-disconnected")).toBeTruthy();
    for (const gone of ["pax8-disconnect", "pax8-test", "pax8-sync", "pax8-companies", "pax8-has-client-id"]) {
      expect(screen.queryByTestId(gone), gone).toBeNull();
    }
    expect(requests(DISCONNECT, "POST")).toHaveLength(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success", message: "Pax8 disconnected" }));
  });

  it("says so again when the page is opened later, and not when Pax8 was never connected", async () => {
    server.data = null;
    server.disconnected = { ...KEPT, mappedOrganizations: 1 };
    const view = render(<Pax8Integration />);
    expect((await screen.findByTestId("pax8-disconnected-notice")).textContent).toContain("1 mapped customer");
    expect((screen.getByTestId("pax8-name") as HTMLInputElement).value).toBe("Production Pax8");
    view.unmount();

    server.disconnected = undefined;
    render(<Pax8Integration />);
    await screen.findByTestId("pax8-save");
    expect(screen.queryByTestId("pax8-disconnected-notice")).toBeNull();
  });

  it("the next connection does not open with the search and page of this one", async () => {
    window.location.hash = "#pax8&companies.q=co-1&subscriptions.page=2";
    await openQuestion();
    confirm();
    await screen.findByTestId("pax8-disconnected-notice");
    expect(window.location.hash).toBe("#pax8");
  });

  it("the notice goes when Pax8 is connected again", async () => {
    server.data = null;
    server.disconnected = KEPT;
    render(<Pax8Integration />);
    await screen.findByTestId("pax8-disconnected-notice");
    fireEvent.change(screen.getByTestId("pax8-client-id"), { target: { value: "id" } });
    fireEvent.change(screen.getByTestId("pax8-client-secret"), { target: { value: "secret" } });
    fireEvent.click(screen.getByTestId("pax8-save"));
    await screen.findByTestId("pax8-status-connected");
    expect(screen.queryByTestId("pax8-disconnected-notice")).toBeNull();
  });

  it("the late numbers of a disconnect do not take a new connection away", async () => {
    let late!: (response: Response) => void;
    await openQuestion();
    const base = fetchWithAuth.getMockImplementation()!;
    let held = false;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/pax8/integration" && !init?.method && !held) {
        held = true;
        return new Promise<Response>((resolve) => { late = resolve; });
      }
      return base(url, init);
    });
    confirm();
    await screen.findByTestId("pax8-disconnected-notice");
    fireEvent.change(screen.getByTestId("pax8-client-id"), { target: { value: "id" } });
    fireEvent.change(screen.getByTestId("pax8-client-secret"), { target: { value: "secret" } });
    fireEvent.click(screen.getByTestId("pax8-save"));
    await screen.findByTestId("pax8-status-connected");

    await act(async () => late(json({ data: null, disconnected: KEPT })));

    expect(screen.getByTestId("pax8-status-connected")).toBeTruthy();
    expect(screen.queryByTestId("pax8-disconnected-notice")).toBeNull();
  });

  it("an error keeps the page as it was, with what was typed", async () => {
    server.disconnect = async () => json({ error: "The server is busy" }, 500);
    render(<Pax8Integration />);
    fireEvent.change(await screen.findByTestId("pax8-name"), { target: { value: "Typed name" } });
    fireEvent.click(screen.getByTestId("pax8-disconnect"));
    confirm();

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("pax8-status-connected")).toBeTruthy();
    expect(screen.getByTestId("pax8-companies")).toBeTruthy();
    expect((screen.getByTestId("pax8-name") as HTMLInputElement).value).toBe("Typed name");
    expect(screen.queryByTestId("pax8-disconnected-notice")).toBeNull();
  });

  it("shows the disconnected page when the answer got lost but the disconnect happened", async () => {
    server.disconnect = async () => {
      server.data = null;
      server.disconnected = KEPT;
      throw new TypeError("Failed to fetch");
    };
    await openQuestion();
    confirm();
    expect(await screen.findByTestId("pax8-disconnected-notice")).toBeTruthy();
  });

  it("an order without an answer: says what to wait for and opens that order", async () => {
    server.disconnect = async () => json({
      error: "An order is open.", code: "PAX8_ORDER_OPEN", openOrders: 1, orderId: "order-9", orgId: "org-a", organizationName: "Example Customer",
    }, 409);
    await openQuestion();
    confirm();

    const refusal = await screen.findByTestId("pax8-disconnect-refused");
    expect(refusal.textContent).toMatch(/order for Example Customer was sent to Pax8.*Wait until.*Reconcile/);
    expect(within(refusal).getByRole("link").getAttribute("href")).toBe("/settings/organizations/org-a#pax8/order-9");
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByTestId("pax8-status-connected")).toBeTruthy();
  });

  it("brings each refusal into view, after the question is gone, and reads it out", async () => {
    server.disconnect = async () => json({
      error: "An order is open.", code: "PAX8_ORDER_OPEN", openOrders: 1, orderId: "order-9", orgId: "org-a", organizationName: "Example Customer",
    }, 409);
    // The question gives the focus back to its button, which scrolls too: the box comes last.
    const shown: Array<{ box: Element; question: Element | null; focus: Element | null }> = [];
    scrollWithinNearest.mockImplementation((box) => {
      shown.push({ box, question: screen.queryByRole("dialog"), focus: document.activeElement });
      return true;
    });
    render(<Pax8Integration />);
    const button = await screen.findByTestId("pax8-disconnect");
    for (const times of [1, 2]) {
      button.focus();
      fireEvent.click(button);
      await screen.findByRole("dialog");
      confirm();
      const refusal = await screen.findByRole("alert");
      expect(refusal).toBe(screen.getByTestId("pax8-disconnect-refused"));
      await waitFor(() => expect(shown).toHaveLength(times));
      expect(shown.at(-1)).toEqual({ box: refusal, question: null, focus: button });
    }
  });

  it("stays open on Escape while the disconnect is on its way", async () => {
    let answer: (res: Response) => void = () => {};
    server.disconnect = () => new Promise<Response>((resolve) => { answer = resolve; });
    await openQuestion();
    confirm();
    await waitFor(() => expect(requests("/pax8/integration/disconnect", "POST")).toHaveLength(1));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    answer(json({ success: true, changed: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a missing second factor reads as a hint", async () => {
    server.disconnect = async () => json({ error: "MFA required" }, 403);
    await openQuestion();
    confirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(showToast.mock.calls[0]![0].message).toMatch(/requires MFA/);
  });

  it("is not offered to a person without the billing permission", async () => {
    permissions = [{ resource: "billing", action: "read" }];
    render(<Pax8Integration />);
    await screen.findByTestId("pax8-status-connected");
    expect(screen.queryByTestId("pax8-disconnect")).toBeNull();
  });

  it("is not offered while Pax8 is not connected", async () => {
    server.data = null;
    render(<Pax8Integration />);
    await screen.findByTestId("pax8-save");
    expect(screen.queryByTestId("pax8-disconnect")).toBeNull();
  });

  it("a late answer of a read from before does not bring the connection back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<Pax8Integration />);
      fireEvent.click(await screen.findByTestId("pax8-sync"));
      await waitFor(() => expect(requests("/pax8/sync", "POST")).toHaveLength(1));
      // The sync is over at the first look, and the page reads the connection again: that answer is late.
      const base = fetchWithAuth.getMockImplementation()!;
      let late: ((response: Response) => void) | undefined;
      let reads = 0;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === "/pax8/integration" && !init?.method) {
          reads += 1;
          if (reads === 1) return json({ data: { ...connection, lastSyncAt: "2026-06-18T12:00:00.000Z" } });
          if (reads === 2) return new Promise<Response>((resolve) => { late = resolve; });
        }
        return base(url, init);
      });
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(late).toBeTruthy());

      fireEvent.click(screen.getByTestId("pax8-disconnect"));
      confirm();
      await screen.findByText("3 linked subscriptions");
      await act(async () => {
        late!(json({ data: connection }));
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(screen.queryByTestId("pax8-status-connected")).toBeNull();
      expect(screen.getByTestId("pax8-disconnected-notice")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
