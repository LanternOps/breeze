import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { authState } = vi.hoisted(() => ({
  authState: {
    user: {
      permissions: [{ resource: "devices", action: "write" }, { resource: "devices", action: "execute" }] as
        | { resource: string; action: string }[]
        | undefined,
    },
  },
}));
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel?: (s: typeof authState) => unknown) =>
    sel ? sel(authState) : authState,
}));
const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));

const { getJwtClaimsMock, orgState } = vi.hoisted(() => ({
  getJwtClaimsMock: vi.fn(() => ({
    scope: "organization" as const,
    partnerId: "p-1" as string | null,
    orgId: "org-1" as string | null,
  })),
  orgState: {
    current: {
      currentOrgId: "org-1" as string | null,
      allOrgs: false,
      organizations: [{ id: "org-1", name: "Acme" }],
    },
  },
}));
vi.mock("@/lib/authScope", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/authScope")>("@/lib/authScope");
  return { ...actual, getJwtClaims: getJwtClaimsMock, useJwtClaims: () => ({ status: 'resolved', claims: getJwtClaimsMock() }) };
});
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: (sel?: (s: typeof orgState.current) => unknown) =>
    sel ? sel(orgState.current) : orgState.current,
}));

import ComplianceDashboard from "./ComplianceDashboard";
import { policyTable, pressPolicyAction } from "./policyListTestkit";
import { fetchWithAuth } from "../../stores/auth";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 400): Response =>
  ({
    ok,
    status,
    statusText: "OK",
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const OVERVIEW = { total: 0, compliant: 0, violations: 0, unknown: 0 };

const POLICY = {
  id: "pol-1",
  name: "Banned Tools",
  orgId: "org-1",
  mode: "blocklist" as const,
  isActive: true,
  enforceMode: true,
  rules: {
    software: [
      { name: "Zoom", vendor: "Zoom Inc", autoRemove: true },
      { name: "Slack", vendor: "Slack Inc" },
    ],
    allowUnknown: true,
  },
};

type PatchResult = { status: number; body: unknown } | null;

function mockEndpoints(patch: PatchResult = null, policy: object = POLICY) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (url === "/software-policies/pol-1" && init?.method === "PATCH" && patch)
      return Promise.resolve(json(patch.body, false, patch.status));
    if (url === "/software-policies/pol-1")
      return Promise.resolve(json({ data: policy }));
    if (url.startsWith("/software-policies/compliance/overview"))
      return Promise.resolve(json(OVERVIEW));
    if (url.startsWith("/software-policies/violations"))
      return Promise.resolve(json({ data: [] }));
    if (url.startsWith("/software-policies?"))
      return Promise.resolve(json({ data: [policy] }));
    return Promise.resolve(json({ data: [] }));
  });
}

async function openEditor() {
  render(<ComplianceDashboard />);
  await waitFor(() =>
    expect(policyTable().getByText("Banned Tools")).toBeInTheDocument(),
  );
  pressPolicyAction("edit", "pol-1");
  await waitFor(() =>
    expect(screen.getByText("Edit Software Policy")).toBeInTheDocument(),
  );
}

function save() {
  fireEvent.click(
    screen.getByText("Update Policy", { selector: 'button[type="submit"]' }),
  );
}

function patchCall() {
  return fetchMock.mock.calls.find(
    (c) =>
      c[0] === "/software-policies/pol-1" &&
      ["PATCH", "PUT"].includes((c[1] as RequestInit)?.method ?? ""),
  );
}

async function savedRules(): Promise<{ name: string; autoRemove?: boolean }[]> {
  await waitFor(() => expect(patchCall()).toBeTruthy());
  return JSON.parse((patchCall()![1] as RequestInit).body as string).rules
    .software;
}

describe("ComplianceDashboard: Uninstall when found (autoRemove)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.user.permissions = [{ resource: "devices", action: "write" }, { resource: "devices", action: "execute" }];
    mockEndpoints();
  });

  it("loads autoRemove into the editor and saves it back in the PATCH body", async () => {
    await openEditor();
    expect(screen.getByTestId("policy-rule-auto-remove-0")).toBeChecked();
    expect(screen.getByTestId("policy-rule-auto-remove-1")).not.toBeChecked();
    fireEvent.change(screen.getAllByPlaceholderText("Reason")[0]!, { target: { value: "Checked" } });
    save();
    const rules = await savedRules();
    expect(rules[0].autoRemove).toBe(true);
    expect(rules[1].autoRemove).toBeUndefined();
  });

  it("drops autoRemove when the mode is not blocklist", async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Mode"), {
      target: { value: "audit" },
    });
    save();
    const rules = await savedRules();
    for (const rule of rules) expect(rule.autoRemove).toBeUndefined();
  });

  it("the 403 ARM_REMOVE_EXECUTE_DENIED message shows", async () => {
    mockEndpoints({
      status: 403,
      body: { error: "raw", code: "ARM_REMOVE_EXECUTE_DENIED" },
    });
    await openEditor();
    save();
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          message: expect.stringContaining(
            "Having Breeze uninstall applications automatically needs",
          ),
        }),
      ),
    );
    expect(JSON.stringify(showToast.mock.calls)).not.toContain(
      "ARM_REMOVE_EXECUTE_DENIED",
    );
  });

  it("SOFTWARE_POLICY_CHANGED shows the reload message", async () => {
    mockEndpoints({
      status: 409,
      body: { error: "raw", code: "SOFTWARE_POLICY_CHANGED" },
    });
    await openEditor();
    save();
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          message: expect.stringContaining("Reload and try again"),
        }),
      ),
    );
  });

  it("the toggle is enabled for a person with devices.execute and disabled without", async () => {
    await openEditor();
    expect(screen.getByTestId("policy-rule-auto-remove-1")).toBeEnabled();
    expect(
      screen.queryByTestId("policy-rule-auto-remove-reason-1"),
    ).not.toBeInTheDocument();
  });

  it("the toggle is disabled without devices.execute, except to turn an existing flag off", async () => {
    authState.user.permissions = [{ resource: "devices", action: "write" }];
    await openEditor();
    expect(screen.getByTestId("policy-rule-auto-remove-1")).toBeDisabled();
    expect(
      screen.getByTestId("policy-rule-auto-remove-reason-1"),
    ).toHaveTextContent("devices.execute");
    expect(screen.getByTestId("policy-rule-auto-remove-0")).toBeEnabled();
  });

  it("without devices.execute, turning Auto-uninstall off is saved as off", async () => {
    authState.user.permissions = [{ resource: "devices", action: "write" }];
    mockEndpoints(null, {
      ...POLICY,
      remediationOptions: { autoUninstall: true, gracePeriod: 48 },
    });
    await openEditor();
    fireEvent.click(screen.getByTestId("policy-auto-uninstall"));
    expect(screen.getByTestId("policy-auto-uninstall")).toBeDisabled();
    save();
    await waitFor(() => expect(patchCall()).toBeTruthy());
    const body = JSON.parse((patchCall()![1] as RequestInit).body as string);
    expect(body.remediationOptions).toEqual({
      autoUninstall: false,
      gracePeriod: 48,
    });
  });
});
