/**
 * The editor and an allowlist that has no software rule and does not allow
 * unknown software: the API refuses automatic uninstall for it on the option,
 * and the editor shows that at the option. Every other field can be saved.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { authState } = vi.hoisted(() => ({
  authState: {
    user: { permissions: [{ resource: "devices", action: "write" }, { resource: "devices", action: "execute" }] },
  },
}));
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel?: (s: typeof authState) => unknown) =>
    sel ? sel(authState) : authState,
}));
const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));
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
import { findPolicy, findInlineAction, pressPolicyAction } from "./policyListTestkit";
import { fetchWithAuth } from "../../stores/auth";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({
    ok: status < 400,
    status,
    statusText: "OK",
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const REFUSAL = {
  error: "raw",
  code: "SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY",
  field: "remediationOptions.autoUninstall",
};
const TEXT = /^An allowlist without software rules that does not allow unknown software cannot have Auto-uninstall on\./;
const AT_OPTION = "policy-auto-uninstall-error";

const stored = {
  id: "pol-1",
  name: "Standard tools",
  orgId: "org-1",
  mode: "allowlist",
  isActive: true,
  enforceMode: false,
  rules: { software: [], allowUnknown: false, executable: [{ name: "setup.exe" }] },
  remediationOptions: null,
};

function mockEndpoints(patchResult: Response, policy: object = stored) {
  const inactive = (policy as { isActive: boolean }).isActive === false;
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/software-policies/pol-1")
      return Promise.resolve(init?.method === "PATCH" ? patchResult : json({ data: policy }));
    if (url.startsWith("/software-policies/compliance/overview"))
      return Promise.resolve(json({ total: 0, compliant: 0, violations: 0, unknown: 0 }));
    if (url.startsWith("/software-policies?"))
      return Promise.resolve(json({ data: inactive && url.includes("isActive=true") ? [] : [policy] }));
    return Promise.resolve(json({ data: [] }));
  });
}
const patches = () =>
  fetchMock.mock.calls
    .filter((c) => (c[1] as RequestInit | undefined)?.method === "PATCH")
    .map((c) => JSON.parse((c[1] as RequestInit).body as string));

async function openEditor() {
  render(<ComplianceDashboard />);
  await findPolicy("Standard tools");
  pressPolicyAction("edit", "pol-1");
  await screen.findByText("Edit Software Policy");
}
const save = () =>
  fireEvent.click(screen.getByText("Update Policy", { selector: 'button[type="submit"]' }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ComplianceDashboard: an allowlist without software rules", () => {
  it("shows the refusal at Auto-uninstall and in the message, and the form stays open", async () => {
    mockEndpoints(json(REFUSAL, 400));
    await openEditor();
    fireEvent.click(screen.getByLabelText("Enforce (auto-remediate)"));
    const option = screen.getByTestId("policy-auto-uninstall");
    fireEvent.click(option);
    expect(screen.queryByTestId(AT_OPTION)).not.toBeInTheDocument();
    save();

    expect(await screen.findByTestId(AT_OPTION)).toHaveTextContent(TEXT);
    expect(option).toHaveAttribute("aria-invalid", "true");
    expect(option.getAttribute("aria-describedby")).toContain(AT_OPTION);
    expect(patches()[0]).toMatchObject({
      enforceMode: true,
      remediationOptions: { autoUninstall: true },
    });
    expect(patches()[0]).not.toHaveProperty("rules");
    expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", message: expect.stringMatching(TEXT) }),
    );

    // Turned off again: the line goes with the setting.
    fireEvent.click(option);
    expect(screen.queryByTestId(AT_OPTION)).not.toBeInTheDocument();
  });

  it("the line goes when the next save starts", async () => {
    mockEndpoints(json(REFUSAL, 400));
    await openEditor();
    fireEvent.click(screen.getByLabelText("Enforce (auto-remediate)"));
    fireEvent.click(screen.getByTestId("policy-auto-uninstall"));
    save();
    await screen.findByTestId(AT_OPTION);

    mockEndpoints(json({ error: "raw", code: "SOFTWARE_POLICY_CHANGED" }, 409));
    save();
    await waitFor(() => expect(patches()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId(AT_OPTION)).not.toBeInTheDocument());
  });

  it("another refusal shows no line at the option", async () => {
    mockEndpoints(json({ error: "raw", code: "SOFTWARE_POLICY_CHANGED" }, 409), {
      ...stored, enforceMode: true, remediationOptions: { autoUninstall: true },
    });
    await openEditor();
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(screen.queryByTestId(AT_OPTION)).not.toBeInTheDocument();
  });

  it("a policy with executable rules only can be renamed and described", async () => {
    mockEndpoints(json({ data: stored }));
    await openEditor();
    fireEvent.change(screen.getByLabelText("Policy Name"), { target: { value: "Renamed" } });
    save();

    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toMatchObject({ name: "Renamed" });
    expect(patches()[0]).not.toHaveProperty("rules");
  });

  it("an empty rule added to it can be taken out again", async () => {
    mockEndpoints(json({ data: stored }));
    await openEditor();
    fireEvent.click(screen.getByText("Add", { selector: "button" }));
    fireEvent.click(screen.getByTitle("Remove rule"));
    save();

    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).not.toHaveProperty("rules");
  });

  it("a policy without executable rules still needs a software rule", async () => {
    mockEndpoints(json({ data: stored }), { ...stored, rules: { software: [], allowUnknown: false } });
    await openEditor();
    save();

    expect(await screen.findByText("At least one software rule is required")).toBeInTheDocument();
    expect(patches()).toEqual([]);
  });

  it("the refusal of switching such a policy on is explained", async () => {
    mockEndpoints(json(REFUSAL, 400), {
      ...stored, isActive: false, enforceMode: true, remediationOptions: { autoUninstall: true },
    });
    render(<ComplianceDashboard />);
    fireEvent.change(await screen.findByTestId("software-policy-status-filter"), { target: { value: "inactive" } });
    fireEvent.click(await findInlineAction('switch-on', 'pol-1'));
    fireEvent.click(await screen.findByTestId("confirm-switch-on-policy"));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", message: expect.stringMatching(TEXT) }),
      ),
    );
  });
});
