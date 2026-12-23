import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DeploymentProgress, {
  DEPLOYMENT_POLL_INTERVAL_MS,
} from "./DeploymentProgress";
import { fetchWithAuth } from "../../stores/auth";

vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: vi.fn(),
}));

const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? "OK" : "ERROR",
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const DEP_ID = "dep-1";

const detailPayload = (
  status: string,
  counts: Partial<{
    pending: number;
    inProgress: number;
    completed: number;
    failed: number;
    cancelled: number;
    total: number;
  }> = {},
) => ({
  data: {
    id: DEP_ID,
    orgId: "org-1",
    name: "Chrome Rollout",
    scheduleType: "immediate",
    createdAt: "2026-07-20T10:00:00Z",
    status,
    counts: {
      pending: 0,
      inProgress: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      total: 0,
      ...counts,
    },
  },
});

const RESULT_COMPLETED = {
  id: "res-1",
  deploymentId: DEP_ID,
  deviceId: "device-1",
  status: "completed",
  startedAt: "2026-07-20T10:01:00Z",
  completedAt: "2026-07-20T10:05:00Z",
  exitCode: 0,
  output: null,
  errorMessage: null,
  retryCount: 0,
  deviceCommandId: null,
  hostname: "WS-01",
  queuedOffline: false,
};

const RESULT_QUEUED_OFFLINE = {
  id: "res-2",
  deploymentId: DEP_ID,
  deviceId: "device-2",
  status: "pending",
  startedAt: null,
  completedAt: null,
  exitCode: null,
  output: null,
  errorMessage: null,
  retryCount: 0,
  deviceCommandId: "cmd-1",
  hostname: "WS-02",
  queuedOffline: true,
};

const RESULT_FAILED_NO_HOSTNAME = {
  id: "res-3",
  deploymentId: DEP_ID,
  deviceId: "device-3-uuid",
  status: "failed",
  startedAt: "2026-07-20T10:01:00Z",
  completedAt: "2026-07-20T10:02:00Z",
  exitCode: 1603,
  output: null,
  errorMessage: "Insufficient disk space",
  retryCount: 0,
  deviceCommandId: null,
  hostname: null,
  queuedOffline: false,
};

const RESULT_MANAGER_UNAVAILABLE = {
  id: "res-4",
  deploymentId: DEP_ID,
  deviceId: "device-4",
  status: "failed",
  startedAt: "2026-07-20T10:01:00Z",
  completedAt: "2026-07-20T10:02:00Z",
  exitCode: null,
  output: null,
  errorMessage:
    "Package manager unavailable on this device: winget.exe not found under WindowsApps",
  retryCount: 0,
  deviceCommandId: null,
  hostname: "WS-04",
  queuedOffline: false,
};

const RESULT_MANAGER_UNAVAILABLE_2 = {
  ...RESULT_MANAGER_UNAVAILABLE,
  id: "res-5",
  deviceId: "device-5",
  hostname: "MB-05",
  errorMessage: "Package manager unavailable on this device: brew not installed",
};

function routeFetch(opts: {
  detail: unknown;
  results?: unknown;
  onMutation?: (url: string) => unknown;
  counters?: { detail?: () => void; results?: () => void };
}) {
  fetchMock.mockImplementation((url: string, options?: RequestInit) => {
    if (options?.method === "POST") {
      return Promise.resolve(jsonResponse(opts.onMutation?.(url) ?? {}));
    }
    if (url.startsWith(`/software/deployments/${DEP_ID}/results`)) {
      opts.counters?.results?.();
      return Promise.resolve(
        jsonResponse(opts.results ?? { data: [], total: 0 }),
      );
    }
    if (url === `/software/deployments/${DEP_ID}`) {
      opts.counters?.detail?.();
      return Promise.resolve(jsonResponse(opts.detail));
    }
    return Promise.resolve(jsonResponse({ data: null }));
  });
}

describe("DeploymentProgress", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the deployment detail, per-device rows, and the queued-offline state", async () => {
    routeFetch({
      detail: detailPayload("in_progress", {
        pending: 1,
        inProgress: 0,
        completed: 1,
        failed: 1,
        total: 3,
      }),
      results: {
        data: [RESULT_COMPLETED, RESULT_QUEUED_OFFLINE, RESULT_FAILED_NO_HOSTNAME],
        total: 3,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);

    expect(await screen.findByText("Chrome Rollout")).toBeInTheDocument();
    expect(screen.getByText("WS-01")).toBeInTheDocument();
    // queuedOffline rows say so instead of a bare pending state.
    expect(screen.getByText("Queued — device offline")).toBeInTheDocument();
    // hostname falls back to the device id.
    expect(screen.getByText("device-3-uuid")).toBeInTheDocument();
    expect(screen.getByText("Insufficient disk space")).toBeInTheDocument();
    expect(screen.getByText("1603")).toBeInTheDocument();

    // Overall: 2 of 3 rows terminal → 67%.
    expect(screen.getByTestId("deployment-percent")).toHaveTextContent("67%");
    expect(screen.getByTestId("deployment-tile-completed")).toHaveTextContent("1");
    expect(screen.getByTestId("deployment-tile-failed")).toHaveTextContent("1");
  });

  it("shows the device display name, falling back to the hostname (#14316)", async () => {
    routeFetch({
      detail: detailPayload("completed", { pending: 0, inProgress: 0, completed: 2, failed: 0, total: 2 }),
      results: {
        data: [
          { ...RESULT_COMPLETED, id: "res-named", deviceDisplayName: "Front Desk PC" },
          { ...RESULT_COMPLETED, id: "res-plain", deviceId: "device-2", hostname: "WS-02", deviceDisplayName: null },
        ],
        total: 2,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);

    expect(await screen.findByText("Front Desk PC")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "WS-01" })).toBeNull();
    expect(screen.getByText("WS-01")).toHaveAttribute("title", "WS-01");
    expect(screen.getByText("WS-02")).toBeInTheDocument();
  });

  it("polls every 5s while in_progress", async () => {
    vi.useFakeTimers();
    let detailCalls = 0;
    routeFetch({
      detail: detailPayload("in_progress", { inProgress: 1, total: 1 }),
      counters: { detail: () => detailCalls++ },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(detailCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEPLOYMENT_POLL_INTERVAL_MS);
    });
    expect(detailCalls).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEPLOYMENT_POLL_INTERVAL_MS);
    });
    expect(detailCalls).toBe(3);
  });

  describe("header status label (#9637)", () => {
    const cases: Array<[string, string, string, Record<string, unknown>]> = [
      ["completed", "Deployment complete", "completed", { completed: 2, total: 2 }],
      ["completed_with_errors", "Completed with errors", "completed_with_errors", { completed: 1, failed: 1, total: 2 }],
      ["failed", "Failed", "failed", { failed: 2, total: 2 }],
      ["cancelled", "Cancelled", "cancelled", { cancelled: 2, total: 2 }],
      ["in_progress", "In progress", "in_progress", { inProgress: 1, total: 1 }],
      ["pending (immediate)", "In progress", "pending", { pending: 1, total: 1 }],
    ];
    it.each(cases)("%s", async (_n, label, status, counts) => {
      routeFetch({ detail: detailPayload(status, counts) });
      render(<DeploymentProgress deploymentId={DEP_ID} />);
      const pct = await screen.findByTestId("deployment-percent");
      expect(pct.nextElementSibling?.textContent).toBe(label);
    });

    it("a pending deployment whose scheduled time has passed reads In progress", async () => {
      const payload = detailPayload("pending", { pending: 1, total: 1 });
      (payload.data as Record<string, unknown>).scheduledAt = "2020-01-01T10:00:00Z";
      routeFetch({ detail: payload });
      render(<DeploymentProgress deploymentId={DEP_ID} />);
      const pct = await screen.findByTestId("deployment-percent");
      expect(pct.nextElementSibling?.textContent).toBe("In progress");
    });

    it("shows Scheduled with the time for a future scheduled deployment", async () => {
      const payload = detailPayload("pending", { pending: 1, total: 1 });
      payload.data.scheduleType = "scheduled";
      (payload.data as Record<string, unknown>).scheduledAt = "2999-06-15T10:00:00Z";
      routeFetch({ detail: payload });
      render(<DeploymentProgress deploymentId={DEP_ID} />);
      const pct = await screen.findByTestId("deployment-percent");
      expect(pct.nextElementSibling?.textContent).toMatch(/^Scheduled for .*2999/);
    });
  });

  it("does not poll once the aggregate status is terminal", async () => {
    vi.useFakeTimers();
    let detailCalls = 0;
    routeFetch({
      detail: detailPayload("completed", { completed: 2, total: 2 }),
      counters: { detail: () => detailCalls++ },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(detailCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEPLOYMENT_POLL_INTERVAL_MS * 3);
    });
    expect(detailCalls).toBe(1);
  });

  it("stops polling on unmount", async () => {
    vi.useFakeTimers();
    let detailCalls = 0;
    routeFetch({
      detail: detailPayload("in_progress", { inProgress: 1, total: 1 }),
      counters: { detail: () => detailCalls++ },
    });

    const { unmount } = render(<DeploymentProgress deploymentId={DEP_ID} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(detailCalls).toBe(1);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEPLOYMENT_POLL_INTERVAL_MS * 3);
    });
    expect(detailCalls).toBe(1);
  });

  it("shows the auto-refresh indicator only while polling is active", async () => {
    routeFetch({
      detail: detailPayload("in_progress", { inProgress: 1, total: 1 }),
    });
    const { unmount } = render(<DeploymentProgress deploymentId={DEP_ID} />);
    expect(await screen.findByTestId("deployment-auto-refresh")).toBeInTheDocument();
    unmount();

    fetchMock.mockReset();
    routeFetch({
      detail: detailPayload("completed", { completed: 1, total: 1 }),
    });
    render(<DeploymentProgress deploymentId={DEP_ID} />);
    expect(await screen.findByText("Chrome Rollout")).toBeInTheDocument();
    expect(screen.queryByTestId("deployment-auto-refresh")).not.toBeInTheDocument();
  });

  it("retries failed devices via runAction and refetches", async () => {
    let detailCalls = 0;
    const mutations: string[] = [];
    routeFetch({
      detail: detailPayload("completed_with_errors", {
        completed: 1,
        failed: 1,
        total: 2,
      }),
      onMutation: (url) => {
        mutations.push(url);
        return { retriedDeviceIds: ["device-3-uuid"], skippedDeviceIds: [] };
      },
      counters: { detail: () => detailCalls++ },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");
    expect(detailCalls).toBe(1);

    const retryButton = screen.getByTestId("deployment-retry-failed");
    expect(retryButton).toBeEnabled();
    fireEvent.click(retryButton);

    await waitFor(() =>
      expect(mutations).toContain(`/software/deployments/${DEP_ID}/retry?orgId=org-1`),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `/software/deployments/${DEP_ID}/retry?orgId=org-1`,
      { method: "POST" },
    );
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
    );
    await waitFor(() => expect(detailCalls).toBe(2));
  });

  it("disables Retry failed when no devices failed", async () => {
    routeFetch({
      detail: detailPayload("completed", { completed: 2, total: 2 }),
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");
    expect(screen.getByTestId("deployment-retry-failed")).toBeDisabled();
  });

  it("cancels a cancellable deployment via runAction", async () => {
    const mutations: string[] = [];
    routeFetch({
      detail: detailPayload("pending", { pending: 2, total: 2 }),
      onMutation: (url) => {
        mutations.push(url);
        return { ...detailPayload("cancelled", { cancelled: 2, total: 2 }), cancelledQueuedCommands: 2 };
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    fireEvent.click(screen.getByTestId("deployment-cancel"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Cancel Chrome Rollout?");
    expect(dialog).toHaveTextContent("2 devices have no result yet");
    expect(dialog).toHaveTextContent(/already sent to a device .* is not stopped/i);
    expect(mutations).toEqual([]);
    fireEvent.click(screen.getByTestId("confirm-cancel-deployment"));
    await waitFor(() =>
      expect(mutations).toContain(`/software/deployments/${DEP_ID}/cancel?orgId=org-1`),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `/software/deployments/${DEP_ID}/cancel?orgId=org-1`,
      { method: "POST", body: JSON.stringify({}) },
    );
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
    );
  });

  it.each<[string, unknown, Record<string, string>]>([
    ["the deployment had ended", detailPayload("completed", { completed: 2, total: 2 }),
      { type: "info", message: "Nothing was cancelled: the deployment had already ended." }],
    ["there was no answer", null,
      { type: "warning", message: "The server did not answer, so it is not known whether the deployment was cancelled. Its status is read again." }],
  ])("does not say that it was cancelled when %s", async (_name, answer, toast) => {
    routeFetch({
      detail: detailPayload("pending", { pending: 2, total: 2 }),
      onMutation: () => { if (!answer) throw new Error("offline"); return answer; },
    });
    render(<DeploymentProgress deploymentId={DEP_ID} />);
    fireEvent.click(await screen.findByTestId("deployment-cancel"));
    const reads = fetchMock.mock.calls.length;
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(toast));
    expect(showToast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(reads + 1));
  });

  it("does not ask again by itself after the deployment ended under the open question", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let status = "pending";
    routeFetch({
      get detail() {
        return status === "failed"
          ? detailPayload("failed", { failed: 2, total: 2 })
          : detailPayload("pending", { pending: 2, total: 2 });
      },
      onMutation: () => {
        status = "pending";
        return { data: {} };
      },
    });
    render(<DeploymentProgress deploymentId={DEP_ID} />);
    fireEvent.click(await screen.findByTestId("deployment-cancel"));
    await screen.findByRole("dialog");
    status = "failed";
    await act(async () => { await vi.advanceTimersByTimeAsync(DEPLOYMENT_POLL_INTERVAL_MS); });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    expect(await screen.findByTestId("deployment-cancel")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("hides Cancel once the deployment is terminal", async () => {
    routeFetch({
      detail: detailPayload("cancelled", { cancelled: 2, total: 2 }),
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");
    expect(screen.queryByTestId("deployment-cancel")).not.toBeInTheDocument();
  });

  it("fires onBack from the back button", async () => {
    routeFetch({
      detail: detailPayload("completed", { completed: 1, total: 1 }),
    });
    const onBack = vi.fn();

    render(<DeploymentProgress deploymentId={DEP_ID} onBack={onBack} />);
    await screen.findByText("Chrome Rollout");

    fireEvent.click(screen.getByTestId("deployment-back"));
    expect(onBack).toHaveBeenCalled();
  });
});

describe("DeploymentProgress — package manager unavailable (#3604)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it("badges a manager-unavailable row as setup needed, not failed", async () => {
    routeFetch({
      detail: detailPayload("completed_with_errors", { failed: 2, total: 2 }),
      results: {
        data: [RESULT_MANAGER_UNAVAILABLE, RESULT_FAILED_NO_HOSTNAME],
        total: 2,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    // The setup-gap row is styled apart from the genuine install failure...
    expect(screen.getByText("Setup needed")).toBeInTheDocument();
    expect(
      screen.getByTestId(`deployment-result-setup-needed-${RESULT_MANAGER_UNAVAILABLE.id}`),
    ).toBeInTheDocument();
    // ...while a real package failure keeps the red "Failed" badge and no
    // setup-needed marker.
    expect(
      within(
        screen.getByTestId(`deployment-result-row-${RESULT_FAILED_NO_HOSTNAME.id}`),
      ).getByText("Failed"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(`deployment-result-setup-needed-${RESULT_FAILED_NO_HOSTNAME.id}`),
    ).not.toBeInTheDocument();
    // The message itself is never swallowed.
    expect(
      screen.getByText(/winget.exe not found under WindowsApps/),
    ).toBeInTheDocument();
  });

  it("groups the affected devices into one summary banner", async () => {
    routeFetch({
      detail: detailPayload("failed", { failed: 2, total: 2 }),
      results: {
        data: [RESULT_MANAGER_UNAVAILABLE, RESULT_MANAGER_UNAVAILABLE_2],
        total: 2,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    const summary = screen.getByTestId("deployment-manager-unavailable-summary");
    expect(summary).toHaveTextContent("2 devices are missing their package manager");
  });

  it("uses the singular form for one affected device", async () => {
    routeFetch({
      detail: detailPayload("failed", { failed: 1, total: 1 }),
      results: { data: [RESULT_MANAGER_UNAVAILABLE], total: 1 },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    expect(
      screen.getByTestId("deployment-manager-unavailable-summary"),
    ).toHaveTextContent("1 device is missing its package manager");
  });

  it("shows no banner when nothing hit a manager gap", async () => {
    routeFetch({
      detail: detailPayload("completed_with_errors", { failed: 1, total: 1 }),
      results: { data: [RESULT_FAILED_NO_HOSTNAME], total: 1 },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    expect(
      screen.queryByTestId("deployment-manager-unavailable-summary"),
    ).not.toBeInTheDocument();
  });
});

describe("DeploymentProgress — in-flight installs (#3578)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const inFlight = (id: string, extra: Record<string, unknown>) => ({
    ...RESULT_QUEUED_OFFLINE,
    id,
    deviceId: `device-${id}`,
    hostname: `HOST-${id}`,
    queuedOffline: false,
    ...extra,
  });

  it("shows the agent's stage and how long it has been in it instead of a bare Pending", async () => {
    routeFetch({
      detail: detailPayload("in_progress", { pending: 3, total: 3 }),
      results: {
        data: [
          inFlight("a", { sentAt: minutesAgo(9), agentStage: null, agentStageAt: null }),
          inFlight("b", { sentAt: minutesAgo(9), agentStage: "downloading", agentStageAt: minutesAgo(3) }),
          inFlight("c", { sentAt: minutesAgo(20), agentStage: "installing", agentStageAt: minutesAgo(12) }),
        ],
        total: 3,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    const rowA = screen.getByTestId("deployment-result-row-a");
    expect(within(rowA).getByText("Sent to agent")).toBeInTheDocument();
    expect(within(rowA).getByTestId("deployment-result-elapsed-a")).toHaveTextContent("for 9 minutes");

    const rowB = screen.getByTestId("deployment-result-row-b");
    expect(within(rowB).getByText("Downloading")).toBeInTheDocument();
    expect(within(rowB).getByTestId("deployment-result-elapsed-b")).toHaveTextContent("for 3 minutes");

    const rowC = screen.getByTestId("deployment-result-row-c");
    expect(within(rowC).getByText("Installing")).toBeInTheDocument();
    expect(within(rowC).getByTestId("deployment-result-elapsed-c")).toHaveTextContent("for 12 minutes");

    // None of them has been quiet past the agent's own ceiling.
    expect(screen.queryByTestId(/^deployment-result-silent-/)).not.toBeInTheDocument();
  });

  it("warns when the agent has been quiet longer than it allows itself", async () => {
    routeFetch({
      detail: detailPayload("in_progress", { pending: 1, total: 1 }),
      results: {
        data: [inFlight("d", { sentAt: minutesAgo(25), agentStage: "downloading", agentStageAt: minutesAgo(18) })],
        total: 1,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    const hint = screen.getByTestId("deployment-result-silent-d");
    expect(hint).toHaveTextContent("No update from the agent for 18 minutes");
    // Quotes the server's timeout so the operator knows what happens next.
    expect(hint).toHaveTextContent("75 minutes");
  });

  it("keeps the queued-offline and terminal rows unchanged", async () => {
    routeFetch({
      detail: detailPayload("in_progress", { pending: 1, completed: 1, total: 2 }),
      results: { data: [RESULT_COMPLETED, RESULT_QUEUED_OFFLINE], total: 2 },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    expect(screen.getByText("Queued — device offline")).toBeInTheDocument();
    expect(screen.queryByTestId(/^deployment-result-elapsed-/)).not.toBeInTheDocument();
  });
});

describe("DeploymentProgress restore-point badge (#4759)", () => {
  const restorePoint = (status: string) => ({
    status,
    requestId: "r-1",
    attemptedAt: "2026-07-20T10:00:30Z",
    durationMs: 900,
    message: null,
    existingPointAgeMinutes: null,
    frequencyMinutes: null,
  });

  it("renders the badge on a device row whose result carries an outcome", async () => {
    routeFetch({
      detail: detailPayload("completed", { completed: 1, total: 1 }),
      results: {
        data: [{ ...RESULT_COMPLETED, restorePoint: restorePoint("created") }],
        total: 1,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    const row = screen.getByTestId("deployment-result-row-res-1");
    expect(within(row).getByTestId("restore-point-badge").textContent).toMatch(
      /restore point creation confirmed/i,
    );
  });

  it("shows only the rows that have an outcome, one badge per device", async () => {
    routeFetch({
      detail: detailPayload("completed", { completed: 2, total: 2 }),
      results: {
        data: [
          { ...RESULT_COMPLETED, restorePoint: restorePoint("requested") },
          { ...RESULT_QUEUED_OFFLINE, restorePoint: null },
        ],
        total: 2,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    expect(screen.getAllByTestId("restore-point-badge")).toHaveLength(1);
    const row = screen.getByTestId("deployment-result-row-res-1");
    expect(within(row).getByTestId("restore-point-badge").textContent).toMatch(/awaiting the device/i);
  });

  it("renders no badge when no row has an outcome (agents that predate #4609)", async () => {
    routeFetch({
      detail: detailPayload("completed", { completed: 1, total: 1 }),
      results: { data: [RESULT_COMPLETED], total: 1 },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    expect(screen.queryByTestId("restore-point-badge")).not.toBeInTheDocument();
  });
});

describe("DeploymentProgress — vendor output beside the exit code (#10307)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  const ESC = "\u001b";
  const RESULT_POST_SCRIPT_FAILED = {
    ...RESULT_FAILED_NO_HOSTNAME,
    id: "res-ctrld",
    hostname: "WS-CTRLD",
    exitCode: 1,
    errorMessage: "post_install_script_failed: post-install script exited with code 1",
    output: [
      ...Array.from({ length: 30 }, (_, i) => `${ESC}[90mINF${ESC}[0m step ${i + 1}`),
      `${ESC}[31mERR${ESC}[0m failed to provision: Invalid provisioning code <img src=x onerror=alert(1)>`,
      "",
    ].join("\n"),
  };

  it("shows a bounded, ANSI-free tail of the device output as plain text", async () => {
    routeFetch({
      detail: detailPayload("failed", { failed: 1, total: 1 }),
      results: { data: [RESULT_POST_SCRIPT_FAILED], total: 1 },
    });

    const { container } = render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    const excerpt = screen.getByTestId(`deployment-result-output-${RESULT_POST_SCRIPT_FAILED.id}`);
    expect(excerpt).toHaveTextContent("Device output (last lines)");
    const text = excerpt.textContent ?? "";
    // The vendor's reason is visible...
    expect(text).toContain("ERR failed to provision: Invalid provisioning code <img src=x onerror=alert(1)>");
    // ...ANSI is gone...
    expect(text).not.toContain(ESC);
    expect(text).not.toContain("[90m");
    // ...the excerpt is the tail, not all 31 lines...
    expect(text).not.toContain("step 20");
    expect(text).toContain("step 30");
    // ...and the output is text, never markup.
    expect(container.querySelector("img")).toBeNull();
    // The agent's error stays alongside it.
    const row = screen.getByTestId(`deployment-result-row-${RESULT_POST_SCRIPT_FAILED.id}`);
    expect(row).toHaveTextContent("post_install_script_failed");
  });

  it("shows no excerpt for a successful row or a failed row with no output", async () => {
    routeFetch({
      detail: detailPayload("completed_with_errors", { completed: 1, failed: 1, total: 2 }),
      results: {
        data: [{ ...RESULT_COMPLETED, output: "installed ok" }, RESULT_FAILED_NO_HOSTNAME],
        total: 2,
      },
    });

    render(<DeploymentProgress deploymentId={DEP_ID} />);
    await screen.findByText("Chrome Rollout");

    expect(screen.queryByTestId(`deployment-result-output-${RESULT_COMPLETED.id}`)).toBeNull();
    expect(screen.queryByTestId(`deployment-result-output-${RESULT_FAILED_NO_HOSTNAME.id}`)).toBeNull();
  });
});
