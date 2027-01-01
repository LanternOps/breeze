import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useOrgStore } from "../../stores/orgStore";
import { fetchWithAuth } from "../../stores/auth";
import DeploymentList from "./DeploymentList";
import { PW_ID, PW_ORG, pwCancelAnswer, pwDeployment } from "./deploymentPolicyWindow.testkit";

vi.mock("./fleetDeployment/useFleetDeploymentMode", () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: "", json: async () => payload }) as unknown as Response;
let answer: unknown;
function serve(items: unknown[], total = items.length) {
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
    json(init?.method === "POST" ? answer : { data: items, pagination: { page: 1, limit: 20, total } }));
}
const lastRead = () => new URLSearchParams(String(fetchMock.mock.calls.filter(([, init]) => !init?.method).at(-1)![0]).split("?")[1]);
const cells = async () => within(await screen.findByTestId(`deployment-row-${PW_ID}`)).getAllByRole("cell");

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  window.history.replaceState(null, "", "/software");
  useOrgStore.setState({ currentOrgId: PW_ORG, allOrgs: false } as never);
});

describe("DeploymentList, deployments in maintenance windows", () => {
  it.each([
    ["nothing has started", pwDeployment("pending", { pending: 15, waiting: 12 }), "Starts in maintenance windows · 12 of 15 to start"],
    ["some have started", pwDeployment("in_progress", { pending: 6, waiting: 4, completed: 9 }), "In progress · 4 of 15 to start"],
    ["all have started", pwDeployment("in_progress", { pending: 2, waiting: 0, completed: 13 }), "In progress"],
    ["it has ended", pwDeployment("completed_with_errors", { completed: 14, failed: 1 }), "Completed with errors"],
  ])("says what is still to start when %s", async (_name, item, text) => {
    serve([item]);
    render(<DeploymentList />);
    const [, type, status] = await cells();
    expect(type).toHaveTextContent(/^Maintenance windows of policies$/);
    expect(status!.textContent).toBe(text);
  });

  it("a type this page does not know shows its word", async () => {
    serve([pwDeployment("pending", { pending: 1 }, { scheduleType: "full_moon" })]);
    render(<DeploymentList />);
    const [, type, status] = await cells();
    expect(type!.textContent).toBe("full_moon");
    expect(status!.textContent).toBe("Pending");
  });

  it("filters by the new type, and keeps it in the address, on the next page and after a reload", async () => {
    serve([pwDeployment("pending", { pending: 2, waiting: 2 })], 45);
    const { unmount } = render(<DeploymentList />);
    await cells();
    fireEvent.change(screen.getByTestId("deployment-type-filter"), { target: { value: "policy_window" } });
    await waitFor(() => expect(lastRead().get("scheduleType")).toBe("policy_window"));
    expect(window.location.hash).toContain("type=policy_window");
    await cells();
    fireEvent.click(screen.getByTestId("deployment-page-next"));
    await waitFor(() => expect(lastRead().get("page")).toBe("2"));
    expect(lastRead().get("scheduleType")).toBe("policy_window");
    unmount();
    render(<DeploymentList />);
    await cells();
    expect(screen.getByTestId("deployment-type-filter")).toHaveValue("policy_window");
    expect(lastRead().get("scheduleType")).toBe("policy_window");
  });

  it("the cancel question separates what waits from what may be with a device", async () => {
    answer = pwCancelAnswer({ cancelledWaiting: 12, cancelledQueued: 0, alreadyHandedOver: 2 });
    serve([pwDeployment("in_progress", { pending: 14, waiting: 12, completed: 1 })]);
    render(<DeploymentList />);
    fireEvent.click(await screen.findByTestId(`deployment-cancel-${PW_ID}`));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("12 devices have not started and will not install.");
    expect(dialog).toHaveTextContent("2 installs may already be with their devices.");
    fireEvent.click(screen.getByTestId("confirm-cancel-deployment"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: "success",
      message: "12 devices were cancelled and will not install. 2 installs were already handed over: they finish, and their results are shown.",
    }));
  });

  it("offers no Cancel for a deployment without devices", async () => {
    serve([pwDeployment("pending", {})]);
    render(<DeploymentList />);
    await cells();
    expect(screen.queryByTestId(`deployment-cancel-${PW_ID}`)).toBeNull();
  });
});
