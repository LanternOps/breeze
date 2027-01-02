/**
 * The policy editor names the executable rules a policy carries. It does not
 * edit them: a save sends the software rules only, and the API keeps the rest.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => {
    const state = { user: { permissions: [{ resource: "devices", action: "*" }] } };
    return sel ? sel(state) : state;
  },
}));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/authScope", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/authScope")>("@/lib/authScope");
  return {
    ...actual,
    getJwtClaims: () => ({ scope: "organization", partnerId: "p-1", orgId: "org-1" }),
  };
});
vi.mock("../../stores/orgStore", () => {
  const state = {
    currentOrgId: "org-1",
    allOrgs: false,
    organizations: [{ id: "org-1", name: "Acme" }],
  };
  return {
    useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state),
  };
});

import ComplianceDashboard from "./ComplianceDashboard";
import { findPolicy, pressPolicyAction } from "./policyListTestkit";
import PolicyForm from "./PolicyForm";
import { fetchWithAuth } from "../../stores/auth";

const NOTE = "policy-executable-rules-note";
const setMode = (mode: string) =>
  fireEvent.change(screen.getByLabelText("Mode"), { target: { value: mode } });

describe("PolicyForm: a policy with executable rules", () => {
  const renderForm = (executableRuleCount?: number) =>
    render(
      <PolicyForm
        policyId="pol-1"
        executableRuleCount={executableRuleCount}
        defaultValues={{ mode: "allowlist", software: [{ name: "Zoom" }] }}
      />,
    );

  it.each([[undefined], [0]])("shows no line for a count of %s, also when the mode changes", (count) => {
    renderForm(count);
    expect(screen.queryByTestId(NOTE)).not.toBeInTheDocument();
    setMode("blocklist");
    expect(screen.queryByTestId(NOTE)).not.toBeInTheDocument();
  });

  it("one rule", () => {
    renderForm(1);
    expect(screen.getByTestId(NOTE)).toHaveTextContent(
      /^This policy also has 1 executable rule\. It stays as it is when you save\.$/,
    );
  });

  it("several rules", () => {
    renderForm(3);
    expect(screen.getByTestId(NOTE)).toHaveTextContent(
      /^This policy also has 3 executable rules\. They stay as they are when you save\.$/,
    );
  });

  it.each([
    [1, "This policy also has 1 executable rule. It stays as it is when you save and follows the new mode."],
    [3, "This policy also has 3 executable rules. They stay as they are when you save and follow the new mode."],
  ])("%s with the mode changed, until it is set back", (count, text) => {
    renderForm(count);
    const before = screen.getByTestId(NOTE).textContent;

    setMode("blocklist");
    expect(screen.getByTestId(NOTE).textContent).toBe(text);

    setMode("allowlist");
    expect(screen.getByTestId(NOTE).textContent).toBe(before);
  });
});

describe("ComplianceDashboard: editing a policy with executable rules", () => {
  const fetchMock = vi.mocked(fetchWithAuth);
  const json = (payload: unknown): Response =>
    ({
      ok: true,
      status: 200,
      statusText: "OK",
      json: vi.fn().mockResolvedValue(payload),
    }) as unknown as Response;

  const stored = {
    id: "pol-1",
    name: "Standard tools",
    orgId: "org-1",
    mode: "allowlist",
    isActive: true,
    enforceMode: false,
    rules: {
      software: [{ name: "Zoom" }],
      allowUnknown: true,
      executable: [{ name: "setup.exe" }, { name: "updater.exe" }],
    },
    remediationOptions: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation((url: string) => {
      if (url === "/software-policies/pol-1") return Promise.resolve(json({ data: stored }));
      if (url.startsWith("/software-policies/compliance/overview"))
        return Promise.resolve(json({ total: 0, compliant: 0, violations: 0, unknown: 0 }));
      if (url.startsWith("/software-policies?")) return Promise.resolve(json({ data: [stored] }));
      return Promise.resolve(json({ data: [] }));
    });
  });

  it("shows their number, and the save sends the software rules only", async () => {
    render(<ComplianceDashboard />);
    await findPolicy("Standard tools");
    pressPolicyAction("edit", "pol-1");

    expect(await screen.findByTestId(NOTE)).toHaveTextContent("This policy also has 2 executable rules.");

    fireEvent.change(screen.getAllByPlaceholderText("Reason")[0]!, { target: { value: "Checked" } });
    fireEvent.click(screen.getByText("Update Policy", { selector: 'button[type="submit"]' }));
    const call = () =>
      fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "PATCH");
    await waitFor(() => expect(call()).toBeTruthy());
    expect(JSON.parse((call()![1] as RequestInit).body as string).rules).toEqual({
      software: [{ name: "Zoom", reason: "Checked" }],
      allowUnknown: true,
    });
  });

  it("shows no line on a new policy", async () => {
    render(<ComplianceDashboard />);
    await findPolicy("Standard tools");
    fireEvent.click(screen.getByText("Create Policy", { selector: "button" }));

    await screen.findByText("Software Rules");
    expect(screen.queryByTestId(NOTE)).not.toBeInTheDocument();
  });
});
