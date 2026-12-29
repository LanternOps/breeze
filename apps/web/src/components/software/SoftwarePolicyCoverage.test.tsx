/**
 * #9635 — a device follows ONE software policy, so a policy can be assigned
 * yet govern no device. The coverage badge says so honestly, and Inventory
 * Approve / Deny surface the API's SOFTWARE_POLICY_WOULD_NOT_APPLY refusal
 * (naming the winning policy) instead of a generic failure.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth: vi.fn(),
}));
const showToast = vi.fn();
vi.mock("../shared/Toast", () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock("./DeviceDrawer", () => ({ default: () => null }));

import SoftwarePolicyCoverageBadge from "./SoftwarePolicyCoverageBadge";
import SoftwareInventory from "./SoftwareInventory";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
    headers: new Headers({ "content-type": "application/json" }),
  }) as unknown as Response;

const WINNER = {
  policyId: "p-allow",
  name: "Default Allowlist",
  mode: "allowlist",
  partnerWide: false,
  configPolicyId: "c-allow",
  configPolicyName: "Default Allowlist Config",
  deviceCount: 4,
};

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useAuthStore.setState({ user: { permissions: [{ resource: "devices", action: "write" }] } as never });
  // The default lists belong to one organization: the row writes need one chosen.
  useOrgStore.setState({
    currentOrgId: "11111111-2222-4333-8444-555566667777",
    allOrgs: false,
    organizations: [{ id: "11111111-2222-4333-8444-555566667777", name: "Org One" }] as never,
    organizationsLoaded: true,
    error: null,
  });
});

/** Opens the row menu of a title in the list's table (the phone cards draw a second one). */
async function openRowMenu(name: string) {
  const table = await screen.findByTestId("software-titles-table");
  fireEvent.click(await within(table).findByRole("button", { name: `Actions for ${name}` }));
}

describe("SoftwarePolicyCoverageBadge", () => {
  it("shows 'Applies to 0 devices' and the winning policy when every assigned device is overridden", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ data: { assignedDeviceCount: 4, appliesToDeviceCount: 0, overriddenBy: [WINNER] } }),
    );

    render(<SoftwarePolicyCoverageBadge policyId="p-block" />);

    const badge = await screen.findByTestId("software-policy-coverage");
    expect(fetchMock).toHaveBeenCalledWith("/software-policies/p-block/coverage");
    expect(badge.textContent).toContain("Applies to 0 devices");
    expect(screen.getByTestId("software-policy-overridden-by").textContent).toContain(
      '"Default Allowlist"',
    );
  });

  it("shows the governed device count when the policy wins somewhere", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ data: { assignedDeviceCount: 5, appliesToDeviceCount: 3, overriddenBy: [{ ...WINNER, deviceCount: 2 }] } }),
    );

    render(<SoftwarePolicyCoverageBadge policyId="p-allow" />);

    const badge = await screen.findByTestId("software-policy-coverage");
    expect(badge.textContent).toContain("Applies to 3 devices");
    expect(badge.getAttribute("data-state")).toBe("applies");
  });

  it("says coverage is unavailable (not 'fine') when the request fails", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "boom" }, 500));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    render(<SoftwarePolicyCoverageBadge policyId="p-err" />);

    const badge = await screen.findByTestId("software-policy-coverage");
    expect(badge.getAttribute("data-state")).toBe("unavailable");
    expect(badge.textContent).toContain("Coverage unavailable");
    warn.mockRestore();
  });

  it("leads to the configuration policy of each policy that wins, and gives one without a name as text", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ data: { assignedDeviceCount: 5, appliesToDeviceCount: 0, overriddenBy: [WINNER, { ...WINNER, policyId: null, name: null, configPolicyId: "c-hidden", configPolicyName: null }] } }),
    );
    render(<SoftwarePolicyCoverageBadge policyId="p-links" />);
    const by = await screen.findByTestId("software-policy-overridden-by");
    expect(within(by).getByRole("link", { name: "Default Allowlist Config" })).toHaveAttribute("href", "/configuration-policies/c-allow");
    expect(within(by).getAllByRole("link")).toHaveLength(1);
    expect(by).toHaveTextContent('Overridden by "Default Allowlist" (Default Allowlist Config), another software policy');
  });

  it("asks once for a policy that is drawn as a row and as a card", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ data: { assignedDeviceCount: 5, appliesToDeviceCount: 3, overriddenBy: [] } }),
    );
    render(<><SoftwarePolicyCoverageBadge policyId="p-two" /><SoftwarePolicyCoverageBadge policyId="p-two" /></>);
    expect(await screen.findAllByText("Applies to 3 devices")).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("labels a partner-wide winner and an unreadable winner", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        data: {
          assignedDeviceCount: 2,
          appliesToDeviceCount: 0,
          overriddenBy: [
            { ...WINNER, name: "MSP Blocklist", partnerWide: true, deviceCount: 1 },
            { ...WINNER, policyId: null, name: null, deviceCount: 1 },
          ],
        },
      }),
    );

    render(<SoftwarePolicyCoverageBadge policyId="p-y" />);

    const by = await screen.findByTestId("software-policy-overridden-by");
    expect(by.textContent).toContain('partner-wide "MSP Blocklist"');
    expect(by.textContent).toContain("another software policy");
    expect(screen.getByTestId("software-policy-coverage").getAttribute("data-state")).toBe("overridden");
  });

  it("says a policy with no assignment is not assigned, not overridden", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ data: { assignedDeviceCount: 0, appliesToDeviceCount: 0, overriddenBy: [] } }),
    );

    render(<SoftwarePolicyCoverageBadge policyId="p-x" />);

    const badge = await screen.findByTestId("software-policy-coverage");
    expect(badge.getAttribute("data-state")).toBe("unassigned");
    expect(screen.queryByTestId("software-policy-overridden-by")).toBeNull();
  });
});

describe("SoftwareInventory Deny refused by the API (#9635)", () => {
  it("toasts the refusal naming the winning policy and its configuration policy", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/software-inventory/deny" && init?.method === "POST") {
        return json(
          {
            error: "server prose",
            code: "SOFTWARE_POLICY_WOULD_NOT_APPLY",
            policyName: "Default Blocklist",
            mode: "blocklist",
            sameMode: false,
            deviceCount: 4,
            winners: [WINNER],
          },
          409,
        );
      }
      return json({
        data: [
          {
            name: "TeamViewer",
            vendor: "TeamViewer",
            deviceCount: 4,
            versions: [],
            firstSeen: null,
            lastSeen: null,
            policyStatus: "no_policy",
          },
        ],
        pagination: { total: 1 },
      });
    });

    render(<SoftwareInventory />);

    await openRowMenu("TeamViewer");
    fireEvent.click(screen.getByRole("menuitem", { name: /Deny/ }));

    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const toast = showToast.mock.calls.at(-1)![0] as { type: string; message: string };
    expect(toast.type).toBe("error");
    expect(toast.message).toContain('"Default Blocklist"');
    expect(toast.message).toContain('"Default Allowlist"');
    expect(toast.message).toContain('"Default Allowlist Config"');
  });

  it("names the policies a new default list now overrides on success", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/software-inventory/approve" && init?.method === "POST") {
        return json(
          {
            success: true,
            policyId: "p-new",
            overrides: [{ ...WINNER, name: "MSP Blocklist", mode: "blocklist", partnerWide: true }],
          },
          201,
        );
      }
      return json({
        data: [
          { name: "Zoom", vendor: null, deviceCount: 4, versions: [], firstSeen: null, lastSeen: null, policyStatus: "no_policy" },
        ],
        pagination: { total: 1 },
      });
    });

    render(<SoftwareInventory />);

    await openRowMenu("Zoom");
    fireEvent.click(screen.getByRole("menuitem", { name: /Approve/ }));
    // It has no publisher, so it is asked first.
    fireEvent.click(await screen.findByTestId("software-titles-ticked-confirm-submit"));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "warning", message: expect.stringContaining('"MSP Blocklist"') }),
      ),
    );
  });
});

describe("SoftwareInventory Approve whose default list was saved but not linked", () => {
  const REASON = "This policy carries privileged access management (PAM) settings; pam.manage_policy is required.";
  const answerWith = (defaultConfigPolicyLink?: unknown) => async (url: string, init?: RequestInit) => {
    if (url === "/software-inventory/approve" && init?.method === "POST") {
      return json({ success: true, policyId: "p-new", ...(defaultConfigPolicyLink ? { defaultConfigPolicyLink } : {}) }, 201);
    }
    return json({
      data: [
        { name: "Zoom", vendor: null, deviceCount: 4, versions: [], firstSeen: null, lastSeen: null, policyStatus: "no_policy" },
      ],
      pagination: { total: 1 },
    });
  };

  it("shows the saved entry and one warning that the default list was not linked, with the API's reason", async () => {
    fetchMock.mockImplementation(answerWith({ linked: false, error: REASON, code: "PAM_MANAGE_POLICY_REQUIRED" }));

    render(<SoftwareInventory />);

    await openRowMenu("Zoom");
    fireEvent.click(screen.getByRole("menuitem", { name: /Approve/ }));
    // It has no publisher, so it is asked first.
    fireEvent.click(await screen.findByTestId("software-titles-ticked-confirm-submit"));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" })),
    );
    const toasts = showToast.mock.calls.map((c) => c[0] as { type: string; message: string });
    expect(toasts).toContainEqual(expect.objectContaining({ type: "success", message: expect.stringContaining('"Zoom" approved and allowed') }));
    const warnings = toasts.filter((t) => t.type === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('"Default Allowlist"');
    expect(warnings[0]!.message).toContain("not linked");
    expect(warnings[0]!.message).toContain(REASON);
  });

  it("shows plain success when the default list was linked", async () => {
    fetchMock.mockImplementation(answerWith({ linked: true }));

    render(<SoftwareInventory />);

    await openRowMenu("Zoom");
    fireEvent.click(screen.getByRole("menuitem", { name: /Approve/ }));
    // It has no publisher, so it is asked first.
    fireEvent.click(await screen.findByTestId("software-titles-ticked-confirm-submit"));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" })),
    );
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/software-inventory?")).length).toBeGreaterThan(1));
    expect(showToast.mock.calls.map((c) => (c[0] as { type: string }).type)).not.toContain("warning");
  });
});
