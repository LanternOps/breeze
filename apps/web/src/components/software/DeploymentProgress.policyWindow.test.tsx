import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { orgConfigPolicies } from "@/lib/orgLinks";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import DeploymentProgress, { DEPLOYMENT_POLL_INTERVAL_MS } from "./DeploymentProgress";
import {
  PW_ID, PW_NOW, PW_ORG, deviceId, pwCancelAnswer, pwDeployment, pwFailed, pwHandedOver, pwRetryAnswer, pwRow, pwWaiting, pwWithoutWindow,
} from "./deploymentPolicyWindow.testkit";

vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: vi.fn(),
}));
const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: "", json: async () => payload }) as unknown as Response;
const MINUTE = 60_000;

/** What the server has now; a test changes it between two reads. */
let detail: ReturnType<typeof pwDeployment>;
let rows: Array<ReturnType<typeof pwRow>>;
let post: (url: string, init: RequestInit) => Response | Promise<Response>;
let intercept: ((url: string) => Response | Promise<Response> | undefined) | undefined;

const calls = (kind: "detail" | "results" | "post") =>
  fetchMock.mock.calls.filter(([url, init]) => {
    if (init?.method === "POST") return kind === "post";
    return kind === (String(url).includes("/results") ? "results" : "detail");
  });
const row = (n: number) => screen.getByTestId(`deployment-result-row-row-${n}`);
const open = async () => {
  const view = render(<DeploymentProgress deploymentId={PW_ID} />);
  await screen.findByTestId("deployment-progress");
  return view;
};
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let hidden = false;
const setHidden = (value: boolean) => act(async () => {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
});

const runnerZone = process.env.TZ;
beforeEach(() => {
  process.env.TZ = "Europe/Berlin";
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(PW_NOW) });
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  hidden = false;
  fetchMock.mockReset();
  showToast.mockReset();
  detail = pwDeployment("in_progress", { pending: 3, waiting: 2, completed: 1 });
  rows = [pwWaiting(1), pwWithoutWindow(2), pwHandedOver(3)];
  post = () => json({});
  intercept = undefined;
  // Answers as the routes do: status, waiting, limit and offset.
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return post(url, init);
    const caught = intercept?.(url);
    if (caught) return caught;
    if (!url.includes("/results")) return json({ data: detail });
    const params = new URLSearchParams(url.split("?")[1]);
    const found = rows.filter((r) =>
      (!params.has("status") || r.status === params.get("status")) && (params.get("waiting") !== "true" || r.waiting === true));
    const offset = Number(params.get("offset") ?? 0);
    return json({ data: found.slice(offset, offset + Number(params.get("limit"))), total: found.length });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (runnerZone === undefined) delete process.env.TZ;
  else process.env.TZ = runnerZone;
});

describe("what a device of a policy window deployment says", () => {
  it("its window opens later: the time in the window's zone, and the viewer's", async () => {
    await open();
    expect(row(1)).toHaveTextContent("Starts in its maintenance window");
    const line = within(row(1)).getByTestId("deployment-result-window-row-1");
    expect(line.textContent).toMatch(/^Opens Sun, Jan 3, 2027, 0?2:00.*EST.*\(.*0?8:00.*your time\)$/);
    expect(row(1)).not.toHaveTextContent("offline");
  });

  it("the viewer's time is left out when both zones show the same clock", async () => {
    rows = [pwWaiting(1, { windowTimezone: "Europe/Paris" })];
    await open();
    expect(within(row(1)).getByTestId("deployment-result-window-row-1")).toHaveTextContent(/^Opens .*0?8:00/);
    expect(row(1)).not.toHaveTextContent("your time");
  });

  it("without the window's zone it shows the viewer's time, and names that zone", async () => {
    rows = [pwWaiting(1, { windowTimezone: undefined })];
    await open();
    expect(within(row(1)).getByTestId("deployment-result-window-row-1")).toHaveTextContent(/0?8:00.*(GMT\+1|CET)/);
    expect(row(1)).not.toHaveTextContent("your time");
  });

  it("its window is open now, or its times are old", async () => {
    rows = [
      pwWaiting(1, { windowOpensAt: "2027-01-02T11:00:00.000Z", windowClosesAt: "2027-01-02T13:00:00.000Z" }),
      pwWaiting(2, { windowOpensAt: "2027-01-01T07:00:00.000Z", windowClosesAt: "2027-01-01T09:00:00.000Z" }),
      pwWaiting(3, { windowOpensAt: null, windowClosesAt: null }),
    ];
    await open();
    expect(row(1)).toHaveTextContent(/Open now, until .*8:00.*EST/);
    for (const n of [2, 3]) expect(row(n)).toHaveTextContent("Its next opening is being looked up.");
  });

  it("no window: when the wait ends, and where to change it", async () => {
    await open();
    expect(row(2)).toHaveTextContent("No maintenance window");
    expect(row(2)).toHaveTextContent(/Waits until .*Feb 5, 2027/);
    expect(within(row(2)).getByRole("link", { name: "Set a window in Configuration Policies" })).toHaveAttribute("href", orgConfigPolicies(PW_ORG));
    expect(row(2)).not.toHaveTextContent("Starts in its maintenance window");
  });

  it("a window that opens too late names its opening and the same way out", async () => {
    rows = [pwWaiting(1, { windowReason: "opens_too_late", windowOpensAt: "2027-03-07T07:00:00.000Z", windowClosesAt: "2027-03-07T09:00:00.000Z" })];
    await open();
    expect(row(1)).toHaveTextContent("Window opens too late");
    expect(row(1)).toHaveTextContent(/Opens .*Mar 7, 2027/);
    expect(row(1)).toHaveTextContent(/Waits until .*Feb 5, 2027/);
    expect(within(row(1)).getByRole("link", { name: "Set a window in Configuration Policies" })).toBeInTheDocument();
  });

  it("an opening without an end is a mark, never shown as a date", async () => {
    rows = [pwWaiting(1, { windowReason: "opens_too_late", windowOpensAt: "2027-02-06T10:00:00.000Z", windowClosesAt: null })];
    await open();
    expect(row(1)).toHaveTextContent("Window opens too late");
    expect(row(1)).not.toHaveTextContent("Feb 6");
  });

  it.each([["with a window", pwWaiting(1, { missedWindow: true })], ["without one now", pwWithoutWindow(1, { missedWindow: true })]])(
    "back from a missed window, %s", async (_name, missed) => {
      rows = [missed];
      await open();
      expect(row(1)).toHaveTextContent("The install could not begin in the last window.");
    });

  it("an earlier install may still run", async () => {
    rows = [pwWaiting(1, { windowReason: "earlier_install_may_run", retryCount: 1, sentAt: "2027-01-02T10:00:00.000Z" })];
    await open();
    expect(row(1)).toHaveTextContent("Starts in its maintenance window");
    expect(row(1)).toHaveTextContent("The earlier install may still be running. The next one starts after it.");
    // The link to the last command is still there: it is not this attempt's.
    expect(row(1)).not.toHaveTextContent("Sent to agent");
    expect(screen.queryByTestId("deployment-result-silent-row-1")).toBeNull();
  });

  it("a device that waits for its window is never called offline, also when the answer says both", async () => {
    rows = [pwWaiting(1, { queuedOffline: true })];
    await open();
    expect(row(1)).toHaveTextContent("Starts in its maintenance window");
    expect(row(1)).not.toHaveTextContent("offline");
  });

  it("cancelled too late, until the outcome is known", async () => {
    rows = [pwHandedOver(1, { cancelRequested: true, agentStage: "installing", agentStageAt: PW_NOW })];
    await open();
    expect(row(1)).toHaveTextContent("Cancelled too late");
    expect(row(1)).toHaveTextContent("The install was already handed over. Its outcome is not known yet.");
    expect(row(1)).not.toHaveTextContent("Installing");
    rows = [pwRow(1, { cancelRequested: true, status: "completed", completedAt: PW_NOW })];
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    await waitFor(() => expect(row(1)).toHaveTextContent("Completed"));
    expect(row(1)).not.toHaveTextContent("Cancelled too late");
  });

  it("an install on its way, and one queued for an offline device, say what they said before", async () => {
    rows = [pwHandedOver(1), pwRow(2, { deviceCommandId: "c", queuedOffline: true })];
    await open();
    expect(row(1)).toHaveTextContent("Sent to agent");
    expect(row(2)).toHaveTextContent("Queued — device offline");
  });

  it("a device that ended without a window keeps the way to change that", async () => {
    const errorMessage = "No maintenance window reached this device in 35 days. The software was not installed.";
    rows = [pwFailed(1, { windowReason: "none", errorMessage }), pwFailed(2)];
    await open();
    expect(row(1)).toHaveTextContent(errorMessage);
    expect(within(row(1)).getByRole("link", { name: "Set a window in Configuration Policies" })).toBeInTheDocument();
    expect(within(row(2)).queryByRole("link", { name: /Configuration Policies/ })).toBeNull();
  });

  it("every link to the policies opens those of the deployment's organization, not of the header's", async () => {
    useOrgStore.setState({ currentOrgId: "5b0c1b2e-0000-4000-8000-0000000000bb", allOrgs: false } as never);
    rows = [pwWithoutWindow(1), pwWaiting(2, { windowReason: "opens_too_late" }), pwFailed(3, { windowReason: "none" })];
    await open();
    const links = screen.getAllByRole("link", { name: "Set a window in Configuration Policies" });
    // The notice, two rows that wait and one that failed.
    expect(links).toHaveLength(4);
    for (const link of links) expect(link.getAttribute("href")).toContain(`org=${PW_ORG}`);
  });

  it("the address names the organization when the answer does not", async () => {
    detail = { ...detail, orgId: undefined as never };
    rows = [pwWithoutWindow(1)];
    render(<DeploymentProgress deploymentId={PW_ID} orgId={PW_ORG} />);
    await screen.findByTestId("deployment-progress");
    for (const link of screen.getAllByRole("link", { name: "Set a window in Configuration Policies" })) {
      expect(link).toHaveAttribute("href", orgConfigPolicies(PW_ORG));
    }
  });

  it("a device that ended because the person who started the deployment lost the permission says so", async () => {
    const errorMessage = "Cancelled before the device received it: the person who requested it no longer has the permission it needs for this device, its organization or its site (authorization_revoked)";
    rows = [pwRow(1, { status: "cancelled", completedAt: PW_NOW, errorMessage })];
    await open();
    expect(row(1)).toHaveTextContent("Cancelled");
    expect(row(1)).toHaveTextContent(errorMessage);
  });
});

describe("the page at a glance", () => {
  it("counts what is to start apart from what is on its way, and never twice", async () => {
    detail = pwDeployment("in_progress", { pending: 6, waiting: 4, completed: 7, failed: 1, cancelled: 1 });
    await open();
    expect(screen.getAllByTestId(/^deployment-tile-/).map((tile) => tile.textContent)).toEqual([
      "To start4", "On its way2", "Completed7", "Failed1", "Cancelled1",
    ]);
    expect(screen.getByTestId("deployment-percent").nextElementSibling).toHaveTextContent(/^In progress · 4 of 15 to start$/);
  });

  it("the tile and the filter open the devices that wait", async () => {
    await open();
    fireEvent.click(screen.getByTestId("deployment-tile-to-start"));
    await waitFor(() => expect(screen.queryByTestId("deployment-result-row-row-3")).toBeNull());
    expect(row(1)).toBeInTheDocument();
    const params = new URLSearchParams(String(calls("results").at(-1)![0]).split("?")[1]);
    expect([params.get("waiting"), params.get("status")]).toEqual(["true", null]);
    expect(screen.getByTestId("deployment-tile-to-start")).toHaveAttribute("aria-pressed", "true");
    const filter = screen.getByTestId("deployment-results-status-filter");
    expect(filter).toHaveValue("waiting");
    fireEvent.change(filter, { target: { value: "completed" } });
    await waitFor(() => expect(String(calls("results").at(-1)![0])).toContain("status=completed"));
    expect(String(calls("results").at(-1)![0])).not.toContain("waiting");
  });

  it("says how many devices have no window in time", async () => {
    rows = [pwWithoutWindow(1), pwWaiting(2, { windowReason: "opens_too_late" }), pwWaiting(3)];
    await open();
    const notice = screen.getByTestId("deployment-without-window");
    expect(notice).toHaveTextContent("2 devices have no maintenance window in time.");
    expect(notice).not.toHaveTextContent("Counted on this page only.");
    rows = [pwWaiting(3)];
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    await waitFor(() => expect(screen.queryByTestId("deployment-without-window")).toBeNull());
  });

  it("does not stay silent about devices without a window on another page", async () => {
    detail = pwDeployment("pending", { pending: 250, waiting: 250 });
    rows = Array.from({ length: 250 }, (_, i) => (i < 200 ? pwWaiting(i + 1) : pwWithoutWindow(i + 1)));
    await open();
    expect(screen.queryByTestId("deployment-without-window")).toBeNull();
    expect(screen.getByTestId("deployment-without-window-not-counted")).toHaveTextContent(
      "No device on this page is without a maintenance window in time. The other pages are not counted.");
    fireEvent.change(screen.getByTestId("deployment-results-status-filter"), { target: { value: "completed" } });
    await screen.findByTestId("deployment-results-no-match");
    expect(screen.queryByTestId("deployment-without-window-not-counted")).toBeNull();
  });

  it("says when no device is left, without a table and without Cancel", async () => {
    detail = pwDeployment("cancelled");
    rows = [];
    await open();
    expect(screen.getByTestId("deployment-no-devices")).toHaveTextContent("No devices are left in this deployment");
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByTestId("deployment-cancel")).toBeNull();
  });
});

describe("reading again", () => {
  const onlyWaiting = () => {
    detail = pwDeployment("pending", { pending: 2, waiting: 2 });
    rows = [pwWaiting(1), pwWithoutWindow(2)];
  };

  it("once a minute while devices only wait, every 5 seconds while one is on its way, not at all at the end", async () => {
    onlyWaiting();
    await open();
    expect(screen.getByTestId("deployment-auto-refresh")).toHaveTextContent("Devices are waiting: refreshed once a minute");
    await pass(MINUTE - 1000);
    expect(calls("detail")).toHaveLength(1);
    detail = pwDeployment("in_progress", { pending: 2, waiting: 1 });
    await pass(2000);
    expect(calls("detail")).toHaveLength(2);
    expect(screen.getByTestId("deployment-auto-refresh")).toHaveTextContent("Auto-refreshing every 5 seconds");
    onlyWaiting();
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    expect(calls("detail")).toHaveLength(3);
    await pass(MINUTE - 5000);
    expect(calls("detail")).toHaveLength(3);
    detail = pwDeployment("completed", { completed: 2 });
    await pass(6000);
    expect(calls("detail")).toHaveLength(4);
    expect(screen.queryByTestId("deployment-auto-refresh")).toBeNull();
    await pass(5 * MINUTE);
    expect(calls("detail")).toHaveLength(4);
  });

  it("not while the tab is hidden; what was missed is read when it is back", async () => {
    await open();
    await setHidden(true);
    await pass(5 * MINUTE);
    expect(calls("detail")).toHaveLength(1);
    await setHidden(false);
    expect(calls("detail")).toHaveLength(2);
    // A short look away missed nothing.
    await setHidden(true);
    await setHidden(false);
    expect(calls("detail")).toHaveLength(2);
  });

  it("a read missed while hidden is not forgotten when the pace changes meanwhile", async () => {
    await open();
    let late: ((response: Response) => void) | undefined;
    intercept = (url) => (url.includes("/results") || late ? undefined : new Promise<Response>((resolve) => { late = resolve; }));
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    expect(calls("detail")).toHaveLength(2);
    await setHidden(true);
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    // The read from before answers: from now on once a minute.
    await act(async () => late!(json({ data: pwDeployment("pending", { pending: 2, waiting: 2 }) })));
    await setHidden(false);
    expect(calls("detail")).toHaveLength(3);
  });

  it("a deployment of an older kind is not read while the tab is hidden either", async () => {
    detail = { ...pwDeployment("in_progress", { pending: 1 }), scheduleType: "immediate" };
    await open();
    await setHidden(true);
    await pass(5 * MINUTE);
    expect(calls("detail")).toHaveLength(1);
    await setHidden(false);
    expect(calls("detail")).toHaveLength(2);
  });

  it("a failed read keeps what is shown and says so once; the next good one takes it back", async () => {
    await open();
    intercept = () => json({}, 500);
    await pass(DEPLOYMENT_POLL_INTERVAL_MS * 3);
    expect(screen.getAllByTestId("deployment-results-stale")).toHaveLength(1);
    expect(row(1)).toHaveTextContent("Starts in its maintenance window");
    expect(showToast).not.toHaveBeenCalled();
    intercept = undefined;
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    await waitFor(() => expect(screen.queryByTestId("deployment-results-stale")).toBeNull());
  });

  it("drops the late answer of a read that is older than the cancel", async () => {
    await open();
    let late: ((response: Response) => void) | undefined;
    intercept = (url) => (url.includes("/results") || late ? undefined : new Promise<Response>((resolve) => { late = resolve; }));
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    expect(late).toBeDefined();
    const old = detail;
    post = () => {
      detail = pwDeployment("cancelled", { cancelled: 3, completed: 1 });
      return json(pwCancelAnswer({ cancelledWaiting: 3, cancelledQueued: 0, alreadyHandedOver: 0 }, detail));
    };
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(screen.getByTestId("deployment-tile-cancelled")).toHaveTextContent("3"));
    await act(async () => late!(json({ data: old })));
    expect(screen.getByTestId("deployment-tile-cancelled")).toHaveTextContent("3");
  });
});

describe("cancel", () => {
  it("names who waits and who may have the install, as it is until the yes, and then as it was asked", async () => {
    detail = pwDeployment("in_progress", { pending: 14, waiting: 12, completed: 1 });
    await open();
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("12 devices have not started and will not install.");
    expect(dialog).toHaveTextContent("2 installs may already be with their devices. An install that a device has finishes, and its result is shown here. One that was not handed over yet is cancelled too.");
    expect(dialog).not.toHaveTextContent("not recorded");
    detail = pwDeployment("in_progress", { pending: 14, waiting: 3, completed: 1 });
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    expect(screen.getByTestId("deployment-tile-to-start")).toHaveTextContent("3");
    // What a cancel now does: the other nine are on their way.
    expect(dialog).toHaveTextContent("3 devices have not started and will not install.");
    expect(dialog).toHaveTextContent("11 installs may already be with their devices.");
    let answer: ((response: Response) => void) | undefined;
    post = () => new Promise<Response>((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId("confirm-cancel-deployment"));
    detail = pwDeployment("in_progress", { pending: 14, waiting: 1, completed: 1 });
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    expect(screen.getByTestId("deployment-tile-to-start")).toHaveTextContent("1");
    expect(dialog).toHaveTextContent("3 devices have not started and will not install.");
    expect(JSON.parse(String(calls("post")[0]![1]!.body))).toEqual({});
    await act(async () => answer!(json(pwCancelAnswer({ cancelledWaiting: 1, cancelledQueued: 0, alreadyHandedOver: 13 }))));
  });

  it("does not call a deployment ended whose installs still run", async () => {
    post = () => json(pwCancelAnswer({ cancelledWaiting: 0, cancelledQueued: 0, alreadyHandedOver: 0 }, pwDeployment("in_progress", { pending: 1, completed: 3 })));
    await open();
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: "info", message: "Nothing was cancelled: every install that is left has already started." }));
  });

  it.each([
    ["ended", pwDeployment("cancelled", { cancelled: 4 }), "Nothing was cancelled: the deployment had already ended."],
    ["goes on", pwDeployment("in_progress", { pending: 1, cancelled: 3 }), "Nothing was cancelled: every install that is left has already started."],
  ])("does not claim what somebody else cancelled in between, when the deployment %s", async (_name, after, message) => {
    post = () => json({ ...pwCancelAnswer({ cancelledWaiting: 0, cancelledQueued: 0, alreadyHandedOver: 0 }, after), cancelledQueuedCommands: 2 });
    await open();
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledWith({ type: "info", message });
  });

  it("without the three numbers the counts still tell whether something was cancelled", async () => {
    post = () => json({ data: pwDeployment("cancelled", { cancelled: 3, completed: 1 }) });
    await open();
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: "success", message: "Deployment cancelled" }));
  });

  it("a question that lost its subject is gone for good, not only hidden", async () => {
    detail = pwDeployment("in_progress", { pending: 1, waiting: 0 });
    rows = [pwHandedOver(1)];
    await open();
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    await screen.findByRole("dialog");
    rows = [pwHandedOver(1, { cancelRequested: true })];
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    detail = pwDeployment("in_progress", { pending: 1, waiting: 1 });
    rows = [pwWaiting(1)];
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    await screen.findByTestId("deployment-cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays away under another filter when every device that is left was cancelled too late", async () => {
    detail = pwDeployment("in_progress", { pending: 1, waiting: 0, cancelled: 1 });
    rows = [pwHandedOver(1, { cancelRequested: true }), pwRow(2, { status: "cancelled" })];
    await open();
    fireEvent.change(screen.getByTestId("deployment-results-status-filter"), { target: { value: "cancelled" } });
    await waitFor(() => expect(screen.queryByTestId("deployment-result-row-row-1")).toBeNull());
    await screen.findByTestId("deployment-result-row-row-2");
    expect(screen.queryByTestId("deployment-cancel")).toBeNull();
    // One goes back to waiting: there is something to cancel again.
    detail = pwDeployment("in_progress", { pending: 2, waiting: 1 });
    await pass(DEPLOYMENT_POLL_INTERVAL_MS);
    expect(await screen.findByTestId("deployment-cancel")).toBeInTheDocument();
  });

  it.each([
    [{ cancelledWaiting: 1, cancelledQueued: 0, alreadyHandedOver: 0 }, "success", "1 device was cancelled and will not install."],
    [{ cancelledWaiting: 2, cancelledQueued: 1, alreadyHandedOver: 1 }, "success", "3 devices were cancelled and will not install. 1 install was already handed over: it finishes, and its result is shown."],
    [{ cancelledWaiting: 0, cancelledQueued: 0, alreadyHandedOver: 2 }, "info", "Nothing was cancelled. 2 installs were already handed over: they finish, and their results are shown."],
    [{ cancelledWaiting: 0, cancelledQueued: 0, alreadyHandedOver: 0 }, "info", "Nothing was cancelled: the deployment had already ended."],
  ])("says what the answer says: %o", async (numbers, type, message) => {
    post = () => json(pwCancelAnswer(numbers));
    await open();
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    fireEvent.click(await screen.findByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type, message }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it("a second press while it runs sends nothing more", async () => {
    let answer: ((response: Response) => void) | undefined;
    post = () => new Promise<Response>((resolve) => { answer = resolve; });
    await open();
    fireEvent.click(screen.getByTestId("deployment-cancel"));
    const yes = await screen.findByTestId("confirm-cancel-deployment");
    fireEvent.click(yes);
    fireEvent.click(yes);
    await waitFor(() => expect(answer).toBeDefined());
    expect(calls("post")).toHaveLength(1);
    await act(async () => answer!(json(pwCancelAnswer({ cancelledWaiting: 2, cancelledQueued: 0, alreadyHandedOver: 1 }))));
  });

  it("is not offered again when every device that is left was cancelled too late", async () => {
    detail = pwDeployment("in_progress", { pending: 1, waiting: 0, cancelled: 2 });
    rows = [pwHandedOver(1, { cancelRequested: true }), pwRow(2, { status: "cancelled" }), pwRow(3, { status: "cancelled" })];
    await open();
    expect(row(1)).toHaveTextContent("Cancelled too late");
    expect(screen.queryByTestId("deployment-cancel")).toBeNull();
  });
});

describe("retry", () => {
  const withFailed = () => {
    detail = pwDeployment("in_progress", { pending: 1, waiting: 1, failed: 2 });
    rows = [pwWaiting(1), pwFailed(2), pwFailed(3)];
  };
  const body = () => JSON.parse(String(calls("post")[0]![1]!.body));

  it("is offered as soon as a device failed, and asks first: windows, 35 days, and that an installer may run again", async () => {
    withFailed();
    await open();
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("2 failed devices go back to waiting."));
    expect(dialog).toHaveTextContent("Each one installs when its maintenance window opens, or soon if it is open now, for up to 35 days.");
    expect(dialog).toHaveTextContent("If a device never answered, its installer may have run already and may run again.");
    expect(calls("post")).toHaveLength(0);
  });

  it("sends exactly the devices it asked about, not one that failed in between", async () => {
    withFailed();
    post = () => json(pwRetryAnswer([deviceId(2)], [deviceId(3)]));
    await open();
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("2 failed devices"));
    rows = [pwFailed(1), pwFailed(2), pwFailed(3)];
    detail = pwDeployment("failed", { failed: 3 });
    await pass(MINUTE);
    expect(screen.getByTestId("deployment-tile-failed")).toHaveTextContent("3");
    expect(dialog).toHaveTextContent("2 failed devices");
    fireEvent.click(screen.getByTestId("confirm-retry-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: "success",
      message: "1 device waits for its maintenance window again. 1 device was skipped: it is not failed any more.",
    }));
    expect(body()).toEqual({ deviceIds: [deviceId(2), deviceId(3)] });
    expect(calls("post")[0]![0]).toBe(`/software/deployments/${PW_ID}/retry?orgId=${PW_ORG}`);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks about every failed device, not only those on the page, and about 1,000 at most", async () => {
    detail = pwDeployment("failed", { failed: 1200 });
    rows = Array.from({ length: 1200 }, (_, i) => pwFailed(i + 1));
    post = () => json(pwRetryAnswer(rows.slice(0, 1000).map((r) => r.deviceId)));
    await open();
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("1,000 failed devices go back to waiting."));
    expect(dialog).toHaveTextContent("200 more failed devices are left. Retry again for them.");
    // On a low screen the text scrolls and the buttons stay.
    const scrolls = within(dialog).getByRole("group");
    expect(scrolls).toHaveClass("overflow-y-auto");
    expect(scrolls).toHaveTextContent("200 more failed devices are left.");
    expect(scrolls).not.toContainElement(screen.getByTestId("confirm-retry-deployment"));
    fireEvent.click(screen.getByTestId("confirm-retry-deployment"));
    await waitFor(() => expect(calls("post")).toHaveLength(1));
    expect(body().deviceIds).toHaveLength(1000);
    expect(new Set(body().deviceIds).size).toBe(1000);
  });

  it("never sends an empty list: the server would take every failed device", async () => {
    withFailed();
    await open();
    rows = [pwWaiting(1)];
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent("No device is failed any more, so there is nothing to retry."));
    fireEvent.click(screen.getByTestId("confirm-retry-deployment"));
    expect(calls("post")).toHaveLength(0);
  });

  it("cannot be confirmed while the devices are read or when that failed, and reads again", async () => {
    withFailed();
    await open();
    intercept = (url) => (url.includes("status=failed") ? json({}, 500) : undefined);
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    fireEvent.click(await screen.findByTestId("confirm-retry-deployment"));
    await screen.findByTestId("retry-deployment-error");
    fireEvent.click(screen.getByTestId("confirm-retry-deployment"));
    expect(calls("post")).toHaveLength(0);
    let answer: (() => void) | undefined;
    intercept = (url) => (url.includes("status=failed") ? new Promise<Response>((resolve) => {
      answer = () => resolve(json({ data: [pwFailed(2), pwFailed(3)], total: 2 }));
    }) : undefined);
    const again = screen.getByTestId("retry-deployment-error-retry");
    again.focus();
    fireEvent.click(again);
    await waitFor(() => expect(answer).toBeDefined());
    // The press keeps its place while it is read, and the dialog keeps the focus after it.
    expect(again).toHaveFocus();
    await act(async () => answer!());
    await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("2 failed devices"));
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
    expect(screen.getByText(/2 failed devices/).closest('[role="status"]')).not.toBeNull();
    expect(screen.getByTestId("confirm-retry-deployment")).toHaveAttribute("aria-disabled", "false");
  });

  it("a second press while it runs sends nothing more", async () => {
    withFailed();
    let answer: ((response: Response) => void) | undefined;
    post = () => new Promise<Response>((resolve) => { answer = resolve; });
    await open();
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    await waitFor(() => expect(screen.getByTestId("confirm-retry-deployment")).toHaveAttribute("aria-disabled", "false"));
    const yes = screen.getByTestId("confirm-retry-deployment");
    fireEvent.click(yes);
    fireEvent.click(yes);
    await waitFor(() => expect(answer).toBeDefined());
    expect(calls("post")).toHaveLength(1);
    expect(screen.getByTestId("deployment-cancel")).toBeDisabled();
    await act(async () => answer!(json(pwRetryAnswer([deviceId(2), deviceId(3)]))));
  });

  it.each([
    ["nothing was failed any more", () => json(pwRetryAnswer([], [deviceId(2), deviceId(3)])), { type: "info", message: "Nothing was retried: no chosen device is failed any more." }],
    ["the server was silent", () => { throw new TypeError("offline"); }, { type: "warning", message: "The server did not answer, so it is not known whether the retry was accepted. The deployment is read again." }],
    ["the answer names no device", () => json({}), { type: "warning", message: "The server did not answer, so it is not known whether the retry was accepted. The deployment is read again." }],
    ["the answer is not the server's", () => json(null), { type: "warning", message: "The server did not answer, so it is not known whether the retry was accepted. The deployment is read again." }],
  ])("does not say that it was retried when %s", async (_name, answer, toast) => {
    withFailed();
    post = answer as typeof post;
    await open();
    fireEvent.click(screen.getByTestId("deployment-retry-failed"));
    await waitFor(() => expect(screen.getByTestId("confirm-retry-deployment")).toHaveAttribute("aria-disabled", "false"));
    const reads = calls("detail").length;
    fireEvent.click(screen.getByTestId("confirm-retry-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(toast));
    expect(showToast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(calls("detail").length).toBeGreaterThan(reads));
  });
});
