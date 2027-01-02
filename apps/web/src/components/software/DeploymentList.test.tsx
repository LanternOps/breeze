import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useOrgStore } from "../../stores/orgStore";
import DeploymentList from "./DeploymentList";
import { fetchWithAuth } from "../../stores/auth";
import { formatDateTime } from "@/lib/dateTimeFormat";

// Fleet mode (#13183) reads the account store and claims; these suites run as an organization user.
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));

// These read for one organization, which is known.
beforeEach(() => useOrgStore.setState({ currentOrgId: "org-1", allOrgs: false } as never));

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? "OK" : "ERROR",
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

// Node reads process.env.TZ again when it is set, so a test can fix a zone.
const runnerZone = process.env.TZ;
afterEach(() => {
  if (runnerZone === undefined) delete process.env.TZ;
  else process.env.TZ = runnerZone;
});

const DEP_IN_PROGRESS = {
  id: "dep-1",
  orgId: "org-1",
  name: "Chrome Rollout",
  scheduleType: "immediate",
  createdAt: "2026-07-20T10:00:00Z",
  status: "in_progress",
  // 4 of 6 terminal → 67%
  counts: { pending: 1, inProgress: 1, completed: 3, failed: 1, cancelled: 0, total: 6 },
};

const DEP_PENDING = {
  id: "dep-2",
  orgId: "org-1",
  name: "Zoom Update",
  scheduleType: "scheduled",
  scheduledAt: "2026-08-01T09:00:00Z",
  createdAt: "2026-07-21T10:00:00Z",
  status: "pending",
  counts: { pending: 4, inProgress: 0, completed: 0, failed: 0, cancelled: 0, total: 4 },
};

const DEP_COMPLETED = {
  id: "dep-3",
  orgId: "org-1",
  name: "Firefox Patch",
  scheduleType: "maintenance",
  createdAt: "2026-07-19T10:00:00Z",
  status: "completed",
  counts: { pending: 0, inProgress: 0, completed: 2, failed: 0, cancelled: 0, total: 2 },
};

const listPayload = (data: unknown[], total = data.length) => ({
  data,
  pagination: { page: 1, limit: 20, total },
});

describe("DeploymentList", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
    window.history.replaceState(null, "", "/software");
  });

  it("fetches page 1 from the API and renders the returned rows", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(listPayload([DEP_IN_PROGRESS, DEP_PENDING, DEP_COMPLETED])),
    );

    render(<DeploymentList />);

    expect(await screen.findByText("Chrome Rollout")).toBeInTheDocument();
    expect(screen.getByText("Zoom Update")).toBeInTheDocument();
    expect(screen.getByText("Firefox Patch")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/software/deployments?page=1&limit=20");

    // Status badges use the canonical status for logic and i18n for display.
    expect(screen.getAllByText("In progress").length).toBeGreaterThan(0);
  });

  it("renders the progress bar for an in_progress deployment (canonical status, not translated text)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(listPayload([DEP_IN_PROGRESS, DEP_COMPLETED])),
    );

    render(<DeploymentList />);
    await screen.findByText("Chrome Rollout");

    // Regression: the old code compared item.status against i18n.t(...running3)
    // ("running"), so the bar never rendered for real API statuses.
    const progress = screen.getByTestId("deployment-progress-dep-1");
    expect(progress).toHaveTextContent("67%");
    // Terminal rows show no progress bar.
    expect(screen.queryByTestId("deployment-progress-dep-3")).not.toBeInTheDocument();
  });

  it("shows 100% (not a dash) for a completed deployment, matching the detail view", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([DEP_COMPLETED])));

    render(<DeploymentList />);
    await screen.findByText("Firefox Patch");

    expect(screen.getByTestId("deployment-progress-done-dep-3")).toHaveTextContent("100%");
  });

  it("spells the cancelled status 'Cancelled', matching the detail view", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        listPayload([
          {
            ...DEP_COMPLETED,
            id: "dep-4",
            name: "Cancelled Job",
            status: "cancelled",
            counts: { pending: 0, inProgress: 0, completed: 0, failed: 0, cancelled: 2, total: 2 },
          },
        ]),
      ),
    );

    render(<DeploymentList />);
    await screen.findByText("Cancelled Job");

    expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
    expect(screen.queryByText("Canceled")).not.toBeInTheDocument();
  });

  it("tells the page about a cancellation, which reads the list again with the numbers above it", async () => {
    fetchMock.mockImplementation((url: string, options?: RequestInit) =>
      Promise.resolve(jsonResponse(
        options?.method === "POST"
          ? { data: { ...DEP_PENDING, status: "cancelled", counts: { ...DEP_PENDING.counts, pending: 0, cancelled: 4 } } }
          : listPayload([DEP_PENDING]),
      )),
    );
    const onChanged = vi.fn();
    const { rerender } = render(<DeploymentList refreshToken={0} onChanged={onChanged} />);
    fireEvent.click(await screen.findByTestId("deployment-cancel-dep-2"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/software/deployments?")).length;
    expect(reads()).toBe(1);
    rerender(<DeploymentList refreshToken={1} onChanged={onChanged} />);
    await waitFor(() => expect(reads()).toBe(2));
  });

  it("shows Cancel only for pending/in_progress rows and cancels via POST + refetch", async () => {
    let listCalls = 0;
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (url.startsWith("/software/deployments?")) {
        listCalls++;
        return Promise.resolve(
          jsonResponse(listPayload([DEP_IN_PROGRESS, DEP_PENDING, DEP_COMPLETED])),
        );
      }
      if (url.includes("/cancel") && options?.method === "POST") {
        return Promise.resolve(jsonResponse({ data: { ...DEP_PENDING, status: "cancelled", counts: { ...DEP_PENDING.counts, pending: 0, cancelled: 4 } }, cancelledQueuedCommands: 1 }));
      }
      return Promise.resolve(jsonResponse({ data: null }));
    });

    render(<DeploymentList />);
    await screen.findByText("Zoom Update");

    // Regression: the old code compared item.status against i18n.t(...pending),
    // so the Cancel button never rendered. Canonical statuses restore it.
    expect(screen.getByTestId("deployment-cancel-dep-2")).toBeInTheDocument();
    expect(screen.getByTestId("deployment-cancel-dep-1")).toBeInTheDocument();
    expect(screen.queryByTestId("deployment-cancel-dep-3")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("deployment-cancel-dep-2"));
    // It asks first, and says what a cancellation does not stop.
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Cancel Zoom Update?");
    expect(dialog).toHaveTextContent("4 devices are still pending. They are cancelled");
    expect(dialog).not.toHaveTextContent("already running");
    expect(dialog).toHaveTextContent(/already sent to a device .* is not stopped/i);
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("/cancel"), expect.anything());
    fireEvent.click(screen.getByTestId("confirm-cancel-deployment"));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/software/deployments/dep-2/cancel?orgId=org-1",
        { method: "POST", body: JSON.stringify({}) },
      ),
    );
    // runAction surfaced the outcome and the list was refetched.
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
    );
    await waitFor(() => expect(listCalls).toBe(2));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not select the row when Cancel is clicked", async () => {
    fetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (options?.method === "POST") {
        return Promise.resolve(jsonResponse({ data: DEP_PENDING, cancelledQueuedCommands: 0 }));
      }
      return Promise.resolve(jsonResponse(listPayload([DEP_PENDING])));
    });
    const onSelectDeployment = vi.fn();

    render(<DeploymentList onSelectDeployment={onSelectDeployment} />);
    await screen.findByText("Zoom Update");

    fireEvent.click(screen.getByTestId("deployment-cancel-dep-2"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(onSelectDeployment).not.toHaveBeenCalled();
  });

  it("sends nothing when the cancellation is not confirmed", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([DEP_PENDING])));
    render(<DeploymentList />);
    await screen.findByText("Zoom Update");
    fireEvent.click(screen.getByTestId("deployment-cancel-dep-2"));
    fireEvent.click(await screen.findByRole("button", { name: "Keep deployment" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  /** The parameters of each read of the list, first to last. */
  const listReads = () => fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/software/deployments?"))
    .map((url) => Object.fromEntries(new URLSearchParams(url.split("?")[1])));

  it.each([
    // West and east of UTC, so that a day read in UTC gives another result.
    ["America/Los_Angeles", "2026-07-20", "2026-07-20T07:00:00.000Z", "2026-07-21T07:00:00.000Z"],
    ["Asia/Tokyo", "2026-07-20", "2026-07-19T15:00:00.000Z", "2026-07-20T15:00:00.000Z"],
    // The clock goes back at midnight: 4 April has 25 hours there.
    ["America/Santiago", "2026-04-04", "2026-04-04T03:00:00.000Z", "2026-04-05T04:00:00.000Z"],
    // The clock goes forward at midnight: 6 September starts at 01:00 there.
    ["America/Santiago", "2026-09-06", "2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z"],
  ])("asks for the whole chosen day in the reader's own time: %s, %s", async (zone, day, createdFrom, createdBefore) => {
    process.env.TZ = zone;
    fetchMock.mockImplementation(async () => jsonResponse(listPayload([DEP_COMPLETED])));
    const { container } = render(<DeploymentList />);
    await screen.findByText("Firefox Patch");
    for (const input of container.querySelectorAll('input[type="date"]')) fireEvent.change(input, { target: { value: day } });
    await waitFor(() => expect(listReads().at(-1)).toEqual({ page: "1", limit: "20", createdFrom, createdBefore }));
  });

  describe("filters", () => {
    const answers = (answer: (params: URLSearchParams) => unknown) =>
      fetchMock.mockImplementation(async (url: string) => jsonResponse(answer(new URLSearchParams(url.split("?")[1]))));
    const choose = (testId: string, value: string) =>
      fireEvent.change(screen.getByTestId(testId), { target: { value } });

    it("asks the server, goes to page 1 and shows the server's total", async () => {
      answers((params) => params.has("status")
        ? { ...listPayload([DEP_COMPLETED], 31) }
        : { ...listPayload([DEP_IN_PROGRESS], 45) });
      render(<DeploymentList />);
      await screen.findByText("Chrome Rollout");
      expect(screen.getByTestId("deployment-list-count")).toHaveTextContent("45 deployments found.");
      fireEvent.click(screen.getByTestId("deployment-page-next"));
      await waitFor(() => expect(listReads().at(-1)).toEqual({ page: "2", limit: "20" }));

      choose("deployment-status-filter", "completed");
      expect(await screen.findByText("Firefox Patch")).toBeInTheDocument();
      expect(listReads().at(-1)).toEqual({ page: "1", limit: "20", status: "completed" });
      expect(screen.getByTestId("deployment-list-count")).toHaveTextContent("31 deployments found.");

      choose("deployment-type-filter", "scheduled");
      await waitFor(() => expect(listReads().at(-1)).toEqual({ page: "1", limit: "20", status: "completed", scheduleType: "scheduled" }));
      // Never one read of the old page with the new filter.
      expect(listReads()).toHaveLength(4);
    });

    it("does not show the rows or the number of one filter as those of the next, and drops a late answer", async () => {
      const pending: Record<string, (value: Response) => void> = {};
      fetchMock.mockImplementation((url: string) => {
        const status = new URLSearchParams(url.split("?")[1]).get("status") ?? "all";
        if (status === "all") return Promise.resolve(jsonResponse(listPayload([DEP_PENDING])));
        return new Promise((resolve) => { pending[status] = resolve; });
      });
      render(<DeploymentList />);
      await screen.findByText("Zoom Update");

      choose("deployment-status-filter", "in_progress");
      expect(screen.queryByText("Zoom Update")).not.toBeInTheDocument();
      expect(screen.getByTestId("deployment-list-count")).not.toHaveTextContent(/\d/);
      expect(await screen.findByTestId("deployment-list-loading")).toBeInTheDocument();
      choose("deployment-status-filter", "completed");
      pending.completed!(jsonResponse(listPayload([DEP_COMPLETED])));
      await screen.findByText("Firefox Patch");
      pending.in_progress!(jsonResponse(listPayload([DEP_IN_PROGRESS])));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByText("Chrome Rollout")).not.toBeInTheDocument();
      expect(screen.getByText("Firefox Patch")).toBeInTheDocument();
    });

    it("reads the filters and the page from the address, once, and writes them there", async () => {
      answers(() => listPayload([DEP_COMPLETED], 90));
      window.history.replaceState(null, "", "/software#deployments&status=failed&type=scheduled&from=2026-07-01&to=2026-07-20&page=2");
      const { container } = render(<DeploymentList />);
      await screen.findByText("Firefox Patch");
      expect(listReads()).toHaveLength(1);
      expect(listReads()[0]).toMatchObject({ page: "2", status: "failed", scheduleType: "scheduled" });
      expect(listReads()[0]).toHaveProperty("createdFrom");
      expect(listReads()[0]).toHaveProperty("createdBefore");
      expect(screen.getByTestId("deployment-status-filter")).toHaveValue("failed");
      expect([...container.querySelectorAll<HTMLInputElement>('input[type="date"]')].map((input) => input.value)).toEqual(["2026-07-01", "2026-07-20"]);

      fireEvent.click(screen.getByTestId("deployment-page-next"));
      expect(window.location.hash).toBe("#deployments&status=failed&type=scheduled&from=2026-07-01&to=2026-07-20&page=3");
      choose("deployment-status-filter", "completed");
      expect(window.location.hash).toBe("#deployments&status=completed&type=scheduled&from=2026-07-01&to=2026-07-20");
      choose("deployment-status-filter", "all");
      choose("deployment-type-filter", "all");
      for (const input of container.querySelectorAll('input[type="date"]')) fireEvent.change(input, { target: { value: "" } });
      expect(window.location.hash).toBe("#deployments");
    });

    it("follows Back and Forward, and takes nothing from an address it cannot read", async () => {
      answers(() => listPayload([DEP_COMPLETED], 90));
      window.history.replaceState(null, "", "/software#deployments&status=nonsense&type=x&from=2026-99-99&to=soon&page=-3");
      render(<DeploymentList />);
      await screen.findByText("Firefox Patch");
      expect(listReads()).toEqual([{ page: "1", limit: "20" }]);
      window.location.hash = "deployments&status=pending&page=2";
      await waitFor(() => expect(listReads().at(-1)).toEqual({ page: "2", limit: "20", status: "pending" }));
    });

    it("tells no match from no deployment at all, and clears the filters", async () => {
      answers((params) => listPayload(params.has("status") ? [] : [DEP_COMPLETED]));
      render(<DeploymentList />);
      await screen.findByText("Firefox Patch");
      choose("deployment-status-filter", "failed");
      expect(await screen.findByTestId("deployment-list-no-match")).toBeInTheDocument();
      expect(screen.queryByTestId("deployment-list-empty")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("deployment-list-no-match-clear-filters"));
      expect(await screen.findByText("Firefox Patch")).toBeInTheDocument();
      expect(screen.getByTestId("deployment-status-filter")).toHaveValue("all");
    });

    it("shows a failed filtered read as an error with Retry, not as none", async () => {
      let fail = true;
      fetchMock.mockImplementation(async (url: string) => {
        if (!url.includes("status=")) return jsonResponse(listPayload([DEP_COMPLETED]));
        return fail ? jsonResponse({}, false) : jsonResponse(listPayload([DEP_IN_PROGRESS]));
      });
      render(<DeploymentList />);
      await screen.findByText("Firefox Patch");
      choose("deployment-status-filter", "in_progress");
      const retry = await screen.findByTestId("deployment-list-error-retry");
      expect(screen.queryByText("Firefox Patch")).not.toBeInTheDocument();
      expect(screen.queryByTestId("deployment-list-no-match")).not.toBeInTheDocument();
      fail = false;
      fireEvent.click(retry);
      expect(await screen.findByText("Chrome Rollout")).toBeInTheDocument();
    });

    it("keeps the pager and its focus while a page loads, and goes back after a page that failed", async () => {
      let answer: ((value: Response) => void) | undefined;
      fetchMock.mockImplementation((url: string) => url.includes("page=2")
        ? new Promise((resolve) => { answer = resolve; })
        : Promise.resolve(jsonResponse(listPayload([DEP_COMPLETED], 45))));
      render(<DeploymentList />);
      await screen.findByText("Firefox Patch");
      const next = screen.getByTestId("deployment-page-next");
      next.focus();
      fireEvent.click(next);
      expect(screen.queryByText("Firefox Patch")).not.toBeInTheDocument();
      expect(screen.getByTestId("deployment-page-next")).toBe(next);
      expect(next).toHaveFocus();
      expect(next).not.toBeDisabled();
      expect(next).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(next);
      expect(listReads()).toHaveLength(2);

      answer!(jsonResponse({}, false));
      await screen.findByTestId("deployment-list-error");
      await waitFor(() => expect(next).toHaveFocus());
      fireEvent.click(screen.getByTestId("deployment-page-prev"));
      expect(await screen.findByText("Firefox Patch")).toBeInTheDocument();
    });

    it("keeps the focus on Next at the last page, and has no pager of another filter", async () => {
      fetchMock.mockImplementation((url: string) => url.includes("status=")
        ? new Promise(() => {})
        : Promise.resolve(jsonResponse(listPayload([DEP_COMPLETED], 25))));
      render(<DeploymentList />);
      await screen.findByText("Firefox Patch");
      const next = screen.getByTestId("deployment-page-next");
      next.focus();
      fireEvent.click(next);
      await screen.findByText("Firefox Patch");
      await waitFor(() => expect(next).toHaveFocus());
      expect(next).toHaveAttribute("aria-disabled", "true");
      choose("deployment-status-filter", "failed");
      expect(screen.queryByTestId("deployment-page-next")).not.toBeInTheDocument();
    });

    it("goes to the last page when the list became shorter than the page on screen", async () => {
      let total = 21;
      answers((params) => ({ data: params.get("page") === "2" && total < 21 ? [] : [DEP_COMPLETED], pagination: { total } }));
      const { rerender } = render(<DeploymentList refreshToken={0} />);
      await screen.findByText("Firefox Patch");
      fireEvent.click(screen.getByTestId("deployment-page-next"));
      await waitFor(() => expect(listReads().at(-1)!.page).toBe("2"));
      await screen.findByText("Firefox Patch");
      total = 20;
      rerender(<DeploymentList refreshToken={1} />);
      await waitFor(() => expect(listReads().at(-1)!.page).toBe("1"));
      expect(await screen.findByText("Firefox Patch")).toBeInTheDocument();
      expect(screen.queryByTestId("deployment-list-empty")).not.toBeInTheDocument();
    });
  });

  it("offers no Cancel to a user who may not deploy", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([DEP_PENDING])));
    render(<DeploymentList canDeploy={false} />);
    expect(await screen.findByText("Zoom Update")).toBeInTheDocument();
    expect(screen.queryByTestId("deployment-cancel-dep-2")).toBeNull();
  });

  it("does not take an answer without a list for an empty list", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));
    render(<DeploymentList />);
    expect(await screen.findByTestId("deployment-list-error-retry")).toBeInTheDocument();
    expect(screen.queryByTestId("deployment-list-empty")).not.toBeInTheDocument();
  });

  async function cancelWith(answer: () => Response | Promise<Response>, after: Record<string, unknown> = DEP_PENDING) {
    let sent = false;
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.includes("/cancel")) return jsonResponse(listPayload([sent ? after : DEP_PENDING]));
      sent = true;
      return answer();
    });
    render(<DeploymentList />);
    fireEvent.click(await screen.findByTestId("deployment-cancel-dep-2"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // The list is read again, whatever came back.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  }
  const counts = (over: Record<string, number>) => ({ pending: 0, inProgress: 0, completed: 0, failed: 0, cancelled: 0, total: 4, ...over });

  it("says so when the deployment had ended and nothing was cancelled", async () => {
    const ended = { ...DEP_PENDING, status: "completed", counts: counts({ completed: 4 }) };
    await cancelWith(() => jsonResponse({ data: ended, cancelledQueuedCommands: 0 }), ended);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: "info", message: "Nothing was cancelled: the deployment had already ended." });
  });

  it("does not speak of started installs when all of them have ended, some of them cancelled before", async () => {
    // The server still calls this mix in progress.
    const mixed = { ...DEP_PENDING, status: "in_progress", counts: counts({ completed: 3, cancelled: 1 }) };
    // What the list showed when the question was asked: it was read before the rest ended.
    const before = counts({ pending: 3, cancelled: 1 });
    fetchMock.mockImplementation(async (url: string) =>
      jsonResponse(url.includes("/cancel") ? { data: mixed, cancelledQueuedCommands: 0 } : listPayload([{ ...DEP_PENDING, counts: before }])));
    render(<DeploymentList />);
    fireEvent.click(await screen.findByTestId("deployment-cancel-dep-2"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: "info", message: "Nothing was cancelled: the deployment had already ended." }));
  });

  it("says so when every install that is left had already started", async () => {
    const running = { ...DEP_PENDING, status: "in_progress", counts: counts({ inProgress: 3, completed: 1 }) };
    await cancelWith(() => jsonResponse({ data: running, cancelledQueuedCommands: 0 }), running);
    expect(showToast).toHaveBeenCalledWith({ type: "info", message: "Nothing was cancelled: every install that is left has already started." });
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["the connection is lost", () => Promise.reject(new Error("offline"))],
    ["a gateway answers with a page and status 200", () => ({ ok: true, status: 200, json: async () => { throw new Error("html"); } }) as unknown as Response],
    ["the answer has no counts", () => jsonResponse({ data: {} })],
    ["a gateway answers", () => ({ ok: false, status: 504, json: async () => { throw new Error("html"); } }) as unknown as Response],
  ])("says that the result is not known when %s, and reads the list again", async (_name, answer) => {
    await cancelWith(answer);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({
      type: "warning",
      message: "The server did not answer, so it is not known whether the deployment was cancelled. Its status is read again.",
    });
  });

  it("fires onSelectDeployment with the deployment id on row click", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([DEP_IN_PROGRESS])));
    const onSelectDeployment = vi.fn();

    render(<DeploymentList onSelectDeployment={onSelectDeployment} />);
    await screen.findByText("Chrome Rollout");

    fireEvent.click(screen.getByTestId("deployment-row-dep-1"));
    expect(onSelectDeployment).toHaveBeenCalledWith("dep-1", "org-1");
  });

  it("has a link on the name that opens the deployment once, and leaves a new tab to the browser", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([DEP_IN_PROGRESS])));
    const onSelectDeployment = vi.fn();
    render(<DeploymentList onSelectDeployment={onSelectDeployment} />);
    const link = await screen.findByRole("link", { name: "Chrome Rollout" });
    expect(link).toHaveAttribute("href", "/software#deployment=dep-1&org=org-1");
    // Ctrl-click: neither the link nor the row under it opens the deployment here.
    fireEvent.click(link, { ctrlKey: true });
    expect(onSelectDeployment).not.toHaveBeenCalled();
    expect(fireEvent.click(link)).toBe(false);
    expect(onSelectDeployment).toHaveBeenCalledTimes(1);
    expect(onSelectDeployment).toHaveBeenCalledWith("dep-1", "org-1");
  });

  it("says how many installs run on when only running ones are left, and offers no cancellation", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([
      { ...DEP_IN_PROGRESS, counts: { pending: 0, inProgress: 6, completed: 0, failed: 0, cancelled: 0, total: 6 } },
    ])));
    render(<DeploymentList />);
    fireEvent.click(await screen.findByTestId("deployment-cancel-dep-1"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("No device is pending any more, so there is nothing left to cancel.");
    expect(dialog).toHaveTextContent("6 devices are already running the install and are not cancelled.");
    expect(screen.getByTestId("confirm-cancel-deployment")).toHaveAttribute("aria-disabled", "true");
  });

  it("shows a deployment that waits for its maintenance window as that, and as pending once it was sent", async () => {
    const waiting = { ...DEP_PENDING, scheduleType: "maintenance", scheduledAt: null, dispatchedAt: null };
    fetchMock.mockResolvedValue(jsonResponse(listPayload([
      waiting,
      { ...waiting, id: "dep-5", dispatchedAt: "2026-08-01T09:00:00Z" },
      { ...DEP_PENDING, id: "dep-6" },
    ])));
    render(<DeploymentList />);
    expect(await screen.findByTestId("deployment-row-dep-2")).toHaveTextContent("Waiting for the maintenance window");
    // The words take more than one line on a phone; the sign beside them keeps its size.
    expect(screen.getByText("Waiting for the maintenance window").querySelector("svg")).toHaveClass("shrink-0");
    for (const id of ["dep-5", "dep-6"]) {
      expect(screen.getByTestId(`deployment-row-${id}`)).toHaveTextContent("Pending");
      expect(screen.getByTestId(`deployment-row-${id}`)).not.toHaveTextContent("Waiting");
    }
  });

  it("says when a planned deployment starts, in the words of its own page, and only while that is to come", async () => {
    const soon = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const planned = { ...DEP_PENDING, scheduledAt: soon };
    fetchMock.mockResolvedValue(jsonResponse(listPayload([
      planned,
      // Due already: it starts within moments.
      { ...planned, id: "past", scheduledAt: new Date(Date.now() - 60_000).toISOString() },
      { ...planned, id: "cancelled", status: "cancelled" },
      { ...planned, id: "running", status: "in_progress" },
      // Its window decides, whatever time came with it.
      { ...planned, id: "window", scheduleType: "maintenance", dispatchedAt: null },
      { ...planned, id: "no-time", scheduledAt: null },
      { ...planned, id: "older-api", scheduledAt: undefined },
      { ...planned, id: "no-date", scheduledAt: "soon" },
    ])));
    render(<DeploymentList />);
    expect(await screen.findByTestId("deployment-start-dep-2")).toHaveTextContent(`Scheduled for ${formatDateTime(soon)}`);
    expect(screen.getByTestId("deployment-row-dep-2")).toHaveTextContent("Pending");
    expect(screen.getAllByTestId(/^deployment-start-/)).toHaveLength(1);
  });

  it("refetches when refreshToken changes", async () => {
    fetchMock.mockResolvedValue(jsonResponse(listPayload([DEP_COMPLETED])));

    const { rerender } = render(<DeploymentList refreshToken={0} />);
    await screen.findByText("Firefox Patch");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(<DeploymentList refreshToken={1} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("shows an error state with retry when the fetch fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "boom" }, false));
    render(<DeploymentList />);

    expect(await screen.findByTestId("deployment-list-error-retry")).toBeInTheDocument();

    fetchMock.mockResolvedValueOnce(jsonResponse(listPayload([DEP_COMPLETED])));
    fireEvent.click(screen.getByTestId("deployment-list-error-retry"));
    expect(await screen.findByText("Firefox Patch")).toBeInTheDocument();
  });
});
