// A server that does not know `policy_window` sends none of its fields. Then the
// list, the page, cancel and retry are what they were before it. Written against
// the code before the change and kept green by it.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useOrgStore } from "../../stores/orgStore";
import { fetchWithAuth } from "../../stores/auth";
import DeploymentList from "./DeploymentList";
import DeploymentProgress from "./DeploymentProgress";

vi.mock("./fleetDeployment/useFleetDeploymentMode", () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: "", json: async () => payload }) as unknown as Response;

const COUNTS = { pending: 3, inProgress: 1, completed: 1, failed: 1, cancelled: 0, total: 6 };
const deployment = (extra: Record<string, unknown> = {}) => ({
  id: "dep-1", orgId: "org-1", name: "Old rollout", scheduleType: "immediate", scheduledAt: null,
  dispatchedAt: "2027-01-01T10:00:00Z", createdAt: "2027-01-01T10:00:00Z", status: "in_progress", counts: COUNTS, ...extra,
});
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, deploymentId: "dep-1", deviceId: `device-${id}`, hostname: `HOST-${id}`, status: "pending", queuedOffline: false,
  startedAt: null, completedAt: null, exitCode: null, output: null, errorMessage: null, retryCount: 0, sentAt: null, ...extra,
});
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
const detailReads = () => fetchMock.mock.calls.filter(([url, init]) => !init?.method && String(url).split("?")[0] === "/software/deployments/dep-1").length;

function serve(item: ReturnType<typeof deployment>, rows: unknown[] = [], answer: unknown = {}) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return json(answer);
    if (url.startsWith("/software/deployments?")) return json({ data: [item], pagination: { page: 1, limit: 20, total: 1 } });
    if (url.includes("/results")) return json({ data: rows, total: rows.length });
    return json({ data: item });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  window.history.replaceState(null, "", "/software");
  useOrgStore.setState({ currentOrgId: "org-1", allOrgs: false } as never);
});
afterEach(() => vi.useRealTimers());

describe("the deployments of a server without policy windows", () => {
  it.each([
    ["immediate", "in_progress", "2027-01-01T10:00:00Z", "Immediate", "In progress"],
    ["scheduled", "pending", null, "Scheduled", "Pending"],
    ["maintenance", "pending", null, "Maintenance", "Waiting for the maintenance window"],
  ])("the list shows %s, %s as before", async (scheduleType, status, dispatchedAt, type, text) => {
    serve(deployment({ scheduleType, status, dispatchedAt }));
    render(<DeploymentList />);
    const cells = within(await screen.findByTestId("deployment-row-dep-1")).getAllByRole("cell");
    expect(cells[1]).toHaveTextContent(new RegExp(`^${type}$`));
    expect(cells[2]).toHaveTextContent(new RegExp(`^${text}$`));
  });

  it("the page has the same five tiles, states and filter", async () => {
    serve(deployment(), [row("a"), row("b", { queuedOffline: true }), row("c", { sentAt: new Date(Date.now() - 180_000).toISOString() })]);
    render(<DeploymentProgress deploymentId="dep-1" />);
    await screen.findByText("Old rollout");
    expect(screen.getAllByTestId(/^deployment-tile-/).map((tile) => tile.textContent)).toEqual([
      "Completed1", "In progress1", "Pending3", "Failed1", "Cancelled0",
    ]);
    expect(screen.getByTestId("deployment-percent").nextElementSibling).toHaveTextContent(/^In progress$/);
    const status = (id: string) => within(screen.getByTestId(`deployment-result-row-${id}`)).getAllByRole("cell")[1];
    expect(status("a")).toHaveTextContent(/^Pending$/);
    expect(status("b")).toHaveTextContent(/^Queued — device offline$/);
    expect(status("c")).toHaveTextContent(/^Sent to agentfor 3 minutes$/);
    expect(within(screen.getByTestId("deployment-results-status-filter")).getAllByRole("option").map((o) => o.getAttribute("value")))
      .toEqual(["all", "pending", "completed", "failed", "cancelled"]);
    expect(screen.getByTestId("deployment-auto-refresh")).toHaveTextContent("Auto-refreshing every 5 seconds");
  });

  it("a deployment that only waits is still read every 5 seconds", async () => {
    vi.useFakeTimers();
    serve(deployment({ scheduleType: "maintenance", status: "pending", dispatchedAt: null, counts: { ...COUNTS, pending: 6, inProgress: 0, completed: 0, failed: 0 } }));
    render(<DeploymentProgress deploymentId="dep-1" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(detailReads()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(detailReads()).toBe(3);
  });

  it("cancel asks and answers as before", async () => {
    serve(deployment(), [], { data: deployment({ counts: { ...COUNTS, pending: 0, cancelled: 3 } }), cancelledQueuedCommands: 1 });
    render(<DeploymentProgress deploymentId="dep-1" />);
    fireEvent.click(await screen.findByTestId("deployment-cancel"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("3 devices are still pending. They are cancelled, and installs that have not been sent to them are not sent.");
    expect(dialog).toHaveTextContent("1 device is already running the install and is not cancelled.");
    expect(dialog).toHaveTextContent("its result is not recorded here.");
    fireEvent.click(screen.getByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: "success", message: "Deployment cancelled" }));
    expect(posts()).toEqual([["/software/deployments/dep-1/cancel?orgId=org-1", { method: "POST", body: "{}" }]]);
  });

  it("retry starts on the click, without a question and without a list of devices", async () => {
    serve(deployment(), [], { retriedDeviceIds: ["d"], skippedDeviceIds: [] });
    render(<DeploymentProgress deploymentId="dep-1" />);
    fireEvent.click(await screen.findByTestId("deployment-retry-failed"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success", message: "Retry started" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts()).toEqual([["/software/deployments/dep-1/retry?orgId=org-1", { method: "POST" }]]);
  });
});
