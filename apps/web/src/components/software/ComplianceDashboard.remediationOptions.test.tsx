/**
 * The policy editor's remediation options (#14840): the grace period field shows
 * what the compliance worker applies, and a save changes only what the person
 * changed in the form.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Auto-uninstall needs devices.execute; this person has it.
vi.mock("../../stores/auth", () => {
  const state = {
    user: { permissions: [{ resource: "devices", action: "write" }, { resource: "devices", action: "execute" }] },
  };
  return {
    fetchWithAuth: vi.fn(),
    useAuthStore: (sel?: (s: typeof state) => unknown) =>
      sel ? sel(state) : state,
  };
});
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/authScope", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/authScope")>("@/lib/authScope");
  return {
    ...actual,
    getJwtClaims: () => ({ scope: "organization", partnerId: "p-1", orgId: "org-1" }),
    useJwtClaims: () => ({ status: 'resolved', claims: { scope: "organization", partnerId: "p-1", orgId: "org-1" } }),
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
import { fetchWithAuth } from "../../stores/auth";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({
    ok: true,
    status: 200,
    statusText: "OK",
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

type Options = Record<string, unknown> | null;

/** The Default Blocklist as Deny creates it: enforced, `remediationOptions` null. */
const policy = (remediationOptions: Options, over: Record<string, unknown> = {}) => ({
  id: "pol-1",
  name: "Default Blocklist",
  orgId: "org-1",
  mode: "blocklist",
  isActive: true,
  enforceMode: true,
  rules: { software: [{ name: "Zoom", vendor: "Zoom Inc", autoRemove: true }] },
  remediationOptions,
  ...over,
});

function serve(stored: ReturnType<typeof policy>) {
  fetchMock.mockImplementation((url: string) => {
    if (url === "/software-policies/pol-1") return Promise.resolve(json({ data: stored }));
    if (url.startsWith("/software-policies/compliance/overview"))
      return Promise.resolve(json({ total: 0, compliant: 0, violations: 0, unknown: 0 }));
    if (url.startsWith("/software-policies?")) return Promise.resolve(json({ data: [stored] }));
    return Promise.resolve(json({ data: [] }));
  });
}

async function openEditor(stored: ReturnType<typeof policy>) {
  serve(stored);
  render(<ComplianceDashboard />);
  await findPolicy("Default Blocklist");
  pressPolicyAction("edit", "pol-1");
  await screen.findByText("Edit Software Policy");
}

const grace = () => screen.getByLabelText("Grace Period (hours)");

/** Saves the form and returns the `remediationOptions` the request carries. */
async function save(method: "PATCH" | "POST" = "PATCH"): Promise<unknown> {
  fireEvent.click(
    screen.getByText(method === "PATCH" ? "Update Policy" : "Create Policy", {
      selector: 'button[type="submit"]',
    }),
  );
  const call = () =>
    fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === method);
  await waitFor(() => expect(call()).toBeTruthy());
  return JSON.parse((call()![1] as RequestInit).body as string).remediationOptions;
}

describe("ComplianceDashboard: remediation options (#14840)", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["no remediation options", null],
    ["options without a grace period", { autoUninstall: true }],
  ])("shows the 0 hours the worker applies for a policy with %s", async (_what, options) => {
    await openEditor(policy(options));
    expect(grace()).toHaveValue(0);
  });

  it("shows a stored grace period as stored", async () => {
    await openEditor(policy({ autoUninstall: true, gracePeriod: 48 }));
    expect(grace()).toHaveValue(48);
  });

  it.each([
    ["no remediation options", null],
    ["options without a grace period", { autoUninstall: true }],
  ])("a save that does not touch the field writes no grace period for a policy with %s", async (_what, options) => {
    await openEditor(policy(options));
    fireEvent.change(screen.getByDisplayValue("Default Blocklist"), {
      target: { value: "Renamed" },
    });
    expect(await save()).not.toHaveProperty("gracePeriod");
  });

  it.each([
    ["the person sets one", null, "12", 12],
    ["a stored one is kept", { gracePeriod: 48 }, null, 48],
    ["a stored one is set to 0", { gracePeriod: 48 }, "0", 0],
    ["a stored 0 is kept", { gracePeriod: 0 }, null, 0],
  ])("writes the grace period when %s", async (_what, options, typed, expected) => {
    await openEditor(policy(options));
    if (typed !== null) fireEvent.change(grace(), { target: { value: typed } });
    expect(await save()).toMatchObject({ gracePeriod: expected });
  });

  it("keeps the options the editor does not show", async () => {
    await openEditor(
      policy({ autoUninstall: true, gracePeriod: 1, cooldownMinutes: 1, notifyUser: true, maintenanceWindowOnly: true }),
    );
    expect(await save()).toEqual({
      autoUninstall: true,
      gracePeriod: 1,
      cooldownMinutes: 1,
      notifyUser: true,
      maintenanceWindowOnly: true,
    });
  });

  it("still disarms install when the mode leaves allowlist, and keeps the cooldown", async () => {
    await openEditor(
      policy({ autoInstall: true, cooldownMinutes: 30 }, { mode: "allowlist", rules: { software: [{ name: "Zoom" }] } }),
    );
    fireEvent.change(screen.getByLabelText("Mode"), { target: { value: "blocklist" } });
    const options = await save();
    expect(options).toMatchObject({ cooldownMinutes: 30 });
    expect(options).not.toHaveProperty("autoInstall");
  });

  // Put under enforcement for the first time: the default a new policy gets.
  it.each([
    ["no remediation options", null, null, { gracePeriod: 24 }],
    ["options without a grace period", { cooldownMinutes: 1 }, null, { gracePeriod: 24, cooldownMinutes: 1 }],
    ["a typed value", null, "12", { gracePeriod: 12 }],
    ["a typed 0", null, "0", { gracePeriod: 0 }],
  ])("turning enforcement on shows 24 hours and writes what the field says: %s", async (_what, options, typed, expected) => {
    await openEditor(policy(options, { enforceMode: false }));
    fireEvent.click(screen.getByLabelText("Enforce (auto-remediate)"));
    expect(grace()).toHaveValue(24);
    fireEvent.click(screen.getByLabelText("Auto-uninstall"));
    if (typed !== null) fireEvent.change(grace(), { target: { value: typed } });
    expect(await save()).toEqual({ autoUninstall: true, ...expected });
  });

  it("turning enforcement on keeps a stored grace period", async () => {
    await openEditor(policy({ gracePeriod: 0 }, { enforceMode: false }));
    fireEvent.click(screen.getByLabelText("Enforce (auto-remediate)"));
    expect(grace()).toHaveValue(0);
    expect(await save()).toMatchObject({ gracePeriod: 0 });
  });

  it("a policy created with enforcement off stores the 24 hours for when it is turned on", async () => {
    serve(policy(null));
    render(<ComplianceDashboard prefill={{ titles: [{ name: "Zoom", vendor: "Zoom Inc" }], mode: "blocklist" }} />);
    await screen.findByText("Create Software Policy");
    expect(await save("POST")).toEqual({ gracePeriod: 24 });
  });

  it("a save with enforcement off leaves the stored options alone", async () => {
    await openEditor(policy({ gracePeriod: 48, cooldownMinutes: 1 }, { enforceMode: false }));
    expect(await save()).toBeUndefined();
  });

  it("a policy created in the editor still gets an explicit 24 hours", async () => {
    serve(policy(null));
    render(<ComplianceDashboard prefill={{ titles: [{ name: "Zoom", vendor: "Zoom Inc" }], mode: "blocklist" }} />);
    await screen.findByText("Create Software Policy");
    fireEvent.click(screen.getByLabelText("Enforce (auto-remediate)"));
    expect(grace()).toHaveValue(24);
    expect(await save("POST")).toEqual({ autoUninstall: false, gracePeriod: 24 });
  });
});
