import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => {
    const state = { user: { permissions: [{ resource: 'devices', action: '*' }] } };
    return sel ? sel(state) : state;
  },
}));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/authScope", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/authScope")>("@/lib/authScope");
  return {
    ...actual,
    getJwtClaims: vi.fn(() => ({ scope: "organization", partnerId: "p-1", orgId: "org-1" })),
    useJwtClaims: () => ({ status: 'resolved', claims: { scope: "organization", partnerId: "p-1", orgId: "org-1" } }),
  };
});
vi.mock("../../stores/orgStore", () => {
  const state = { currentOrgId: "org-1", allOrgs: false, organizations: [{ id: "org-1", name: "Acme" }] };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});

import ComplianceDashboard from "./ComplianceDashboard";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, statusText: "OK", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe("ComplianceDashboard create-policy prefill (#9636)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith("/software-policies/compliance/overview"))
        return Promise.resolve(json({ total: 0, compliant: 0, violations: 0, unknown: 0 }));
      return Promise.resolve(json({ data: [] }));
    });
  });

  it("opens the create form pre-filled with the title, mode and rule", async () => {
    render(<ComplianceDashboard prefill={{ titles: [{ name: "Zoom", vendor: "Zoom Inc" }], mode: "allowlist" }} />);
    const name = await screen.findByPlaceholderText("e.g. Block Unauthorized Software");
    await waitFor(() => expect((name as HTMLInputElement).value).toBe("Zoom Policy"));
    expect((screen.getByLabelText("Mode") as HTMLSelectElement).value).toBe("allowlist");
    expect((screen.getByPlaceholderText("Software name *") as HTMLInputElement).value).toBe("Zoom");
    expect((screen.getByPlaceholderText("Vendor") as HTMLInputElement).value).toBe("Zoom Inc");
  });

  it("a plain Create Policy click (no prefill) opens a blank form", async () => {
    render(<ComplianceDashboard />);
    fireEvent.click(await screen.findByText("Create Policy"));
    const name = await screen.findByPlaceholderText("e.g. Block Unauthorized Software");
    expect((name as HTMLInputElement).value).toBe("");
  });

  it("re-mounts the form when a second prefill arrives", async () => {
    const { rerender } = render(<ComplianceDashboard prefill={{ titles: [{ name: "Zoom", vendor: null }] }} />);
    const name = await screen.findByPlaceholderText("e.g. Block Unauthorized Software");
    await waitFor(() => expect((name as HTMLInputElement).value).toBe("Zoom Policy"));
    fireEvent.change(name, { target: { value: "Edited by user" } });
    rerender(<ComplianceDashboard prefill={{ titles: [{ name: "Slack", vendor: null }] }} />);
    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText("e.g. Block Unauthorized Software") as HTMLInputElement).value,
      ).toBe("Slack Policy"),
    );
  });
});

describe("ComplianceDashboard with several titles of the inventory (#15264)", () => {
  const ZOOM = { name: "Zoom", vendor: "Zoom Inc" };
  const STAR = { name: "Tool *", vendor: "" };
  const names = () => screen.getAllByPlaceholderText("Software name *").map((el) => (el as HTMLInputElement).value);
  const stored = {
    id: "p-1", name: "Banned", orgId: "org-1", mode: "blocklist", isActive: true, enforceMode: false,
    rules: { software: [{ name: "zoom", vendor: "ZOOM INC", reason: "kept" }], allowUnknown: false },
  };
  let policy: () => Response;
  const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => [url, init!.method, JSON.parse(String(init!.body))]);

  beforeEach(() => {
    policy = () => json({ data: stored });
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith("/software-policies/compliance/overview"))
        return Promise.resolve(json({ total: 0, compliant: 0, violations: 0, unknown: 0 }));
      if (url === "/software-policies/p-1") return Promise.resolve(policy());
      return Promise.resolve(json({ data: [] }));
    });
  });

  it("a new policy gets one rule for each title, a removed one is not saved, and the person names it", async () => {
    render(<ComplianceDashboard prefill={{ titles: [ZOOM, STAR, { name: "Slack", vendor: null }], mode: "blocklist" }} />);
    const name = (await screen.findByPlaceholderText("e.g. Block Unauthorized Software")) as HTMLInputElement;
    expect(name.value).toBe("");
    expect(names()).toEqual(["Zoom", "Tool *", "Slack"]);
    fireEvent.click(screen.getAllByTitle("Remove rule")[2]!);
    fireEvent.change(name, { target: { value: "Chat apps" } });
    fireEvent.submit(name.closest("form")!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, method, body] = writes()[0]!;
    expect([url, method, body.name]).toEqual(["/software-policies", "POST", "Chat apps"]);
    // A `*` in an inventory name is part of the name, not a wildcard.
    expect(body.rules.software).toEqual([ZOOM, { name: "Tool *", literalName: true }]);
  });

  it("an existing policy opens with the new titles added and names those it has", async () => {
    render(<ComplianceDashboard prefill={{ titles: [ZOOM, STAR], policyId: "p-1" }} />);
    const notice = await screen.findByTestId("policy-titles-added");
    expect(notice).toHaveTextContent("Titles added to the rules below: 1.");
    expect(notice).toHaveTextContent("Already in this policy, not added again: Zoom");
    expect(names()).toEqual(["zoom", "Tool *"]);
    expect(writes()).toEqual([]);
    fireEvent.submit(screen.getByPlaceholderText("e.g. Block Unauthorized Software").closest("form")!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, method, body] = writes()[0]!;
    expect([url, method]).toEqual(["/software-policies/p-1", "PATCH"]);
    expect(body.rules.software).toEqual([{ name: "zoom", vendor: "ZOOM INC", reason: "kept" }, { name: "Tool *", literalName: true }]);
  });

  it("on an allowlist an added title is allowed, not demanded on every device", async () => {
    policy = () => json({ data: { ...stored, mode: "allowlist" } });
    render(<ComplianceDashboard prefill={{ titles: [STAR], policyId: "p-1" }} />);
    expect(await screen.findByTestId("policy-rule-permitted-1")).toBeChecked();
    expect(screen.getByTestId("policy-rule-permitted-0")).not.toBeChecked();
  });

  it("a title of a new policy stays permitted, not required, when the person changes the mode to Allowlist", async () => {
    render(<ComplianceDashboard prefill={{ titles: [ZOOM], mode: "blocklist" }} />);
    const mode = await screen.findByLabelText("Mode");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.change(screen.getAllByPlaceholderText("Software name *")[1]!, { target: { value: "Agent" } });
    fireEvent.change(mode, { target: { value: "allowlist" } });
    expect(await screen.findByTestId("policy-rule-permitted-0")).toBeChecked();
    // Typed by hand: the person decides, as before.
    expect(screen.getByTestId("policy-rule-permitted-1")).not.toBeChecked();
    fireEvent.submit(mode.closest("form")!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]![2].rules.software).toEqual([{ ...ZOOM, permittedOnly: true }, { name: "Agent" }]);
  });

  it("a title added to a stored blocklist gets it with the mode, and the stored rules stay as they are", async () => {
    render(<ComplianceDashboard prefill={{ titles: [STAR], policyId: "p-1" }} />);
    const mode = await screen.findByLabelText("Mode");
    for (const value of ["allowlist", "blocklist", "allowlist"]) fireEvent.change(mode, { target: { value } });
    expect(await screen.findByTestId("policy-rule-permitted-1")).toBeChecked();
    expect(screen.getByTestId("policy-rule-permitted-0")).not.toBeChecked();
    fireEvent.submit(mode.closest("form")!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]![2].rules.software).toEqual([
      { name: "zoom", vendor: "ZOOM INC", reason: "kept" }, { name: "Tool *", literalName: true, permittedOnly: true },
    ]);
  });

  it("asks before it writes over a policy that somebody changed meanwhile", async () => {
    render(<ComplianceDashboard prefill={{ titles: [STAR], policyId: "p-1" }} />);
    const mode = await screen.findByLabelText("Mode");
    policy = () => json({ data: { ...stored, name: "Renamed", updatedAt: "2027-01-01T00:00:00.000Z" } });
    fireEvent.submit(mode.closest("form")!);
    expect(await screen.findByText(/Renamed/)).toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it.each([
    ["cannot be read", () => ({ ...json({}), ok: false, status: 404 }) as Response],
    ["is written by a configuration policy", () => json({ data: { ...stored, managedByLinkId: "l-1" } })],
  ])("a policy that %s opens nothing and says so", async (_name, answer) => {
    policy = answer;
    vi.mocked(showToast).mockClear();
    render(<ComplianceDashboard prefill={{ titles: [ZOOM], policyId: "p-1" }} />);
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(screen.queryByPlaceholderText("e.g. Block Unauthorized Software")).toBeNull();
  });
});
