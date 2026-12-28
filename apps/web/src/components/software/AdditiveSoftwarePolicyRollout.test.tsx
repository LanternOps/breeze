import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import AdditiveSoftwarePolicyRollout from "./AdditiveSoftwarePolicyRollout";
import { fetchWithAuth } from "../../stores/auth";

const { auth } = vi.hoisted(() => ({ auth: { allowed: true } }));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({ can: () => auth.allowed }),
}));
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: (select: (state: { currentOrgId: string; organizations: Array<{ id: string; name: string }> }) => unknown) =>
    select({ currentOrgId: "org-1", organizations: [{ id: "org-1", name: "Acme" }] }),
}));
vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn() }));

const route = "/software-policies/additive-rollout/org-1";
const preview = {
  enabled: false,
  previewToken: "preview-1",
  previewVersion: "fingerprint-1",
  summary: {
    devicesEvaluated: 3,
    devicesAffected: 1,
    devicesWithNewPolicies: 1,
    devicesWithPotentialPamOverlap: 1,
    devicesWithPamVerdictChanges: 1,
    devicesWithRemediationChanges: 1,
  },
  devices: [{
    deviceId: "device-1",
    name: "Workstation",
    currentPolicyName: "Baseline",
    additionalPolicyNames: ["Org blocks"],
    pamPotentialOverlap: true,
    pamVerdictChanges: [{ path: "setup.exe", before: "allowlist", after: "blocklist" }],
    remediationChanges: [{ name: "Sample App", verb: "uninstall", change: "added" }],
  }],
  sampleLimit: 50,
  detailLimitPerDevice: 25,
  nextOffset: null,
  pamHistoryLimitPerDevice: 25,
};

describe("AdditiveSoftwarePolicyRollout", () => {
  beforeEach(() => {
    auth.allowed = true;
    vi.resetAllMocks();
  });

  it("only offers activation after the organization preview and submits its token", async () => {
    const onEnabled = vi.fn();
    vi.mocked(fetchWithAuth).mockImplementation(async (path) =>
      Response.json(path.endsWith("/preview") ? preview : { enabled: true }),
    );
    render(<AdditiveSoftwarePolicyRollout onEnabled={onEnabled} />);
    expect(screen.queryByRole("button", { name: "Enable additive software policies" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Review additive software policies" }));
    expect(await screen.findByText("setup.exe: Auto-approve → Auto-deny")).toBeInTheDocument();
    expect(screen.getByText("Sample App: uninstall eligibility added")).toBeInTheDocument();
    expect(screen.getByText("Additional policies: Org blocks")).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenNthCalledWith(1, `${route}/preview`, { signal: expect.any(AbortSignal) });

    fireEvent.click(screen.getByRole("button", { name: "Enable additive software policies" }));
    expect(fetchWithAuth).toHaveBeenNthCalledWith(2, `${route}/enable`, {
      method: "POST",
      body: JSON.stringify({ previewToken: "preview-1" }),
    });
    await waitFor(() => expect(onEnabled).toHaveBeenCalledOnce());
  });

  it("requires a fresh preview after the server rejects an expired preview", async () => {
    const onEnabled = vi.fn();
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json({ code: "STALE_ADDITIVE_SOFTWARE_POLICY_PREVIEW", error: "Expired" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...preview, previewToken: "preview-2" }));

    render(<AdditiveSoftwarePolicyRollout onEnabled={onEnabled} />);
    fireEvent.click(screen.getByRole("button", { name: "Review additive software policies" }));
    fireEvent.click(await screen.findByRole("button", { name: "Enable additive software policies" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reload preview" }));

    expect(await screen.findByRole("button", { name: "Enable additive software policies" })).toBeEnabled();
    expect(fetchWithAuth).toHaveBeenNthCalledWith(3, `${route}/preview`, { signal: expect.any(AbortSignal) });
    expect(onEnabled).not.toHaveBeenCalled();
  });

  it("shows another page and keeps the preview token from the same version", async () => {
    const nextDevice = { ...preview.devices[0], deviceId: "device-2", name: "Second workstation" };
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(Response.json({
        ...preview, sampleLimit: 1, nextOffset: 1, summary: { ...preview.summary, devicesAffected: 2, devicesWithNewPolicies: 1 },
      }))
      .mockResolvedValueOnce(Response.json({
        ...preview, sampleLimit: 1, previewToken: "preview-2", devices: [nextDevice],
        summary: { ...preview.summary, devicesAffected: 2, devicesWithNewPolicies: 1 },
      }))
      .mockResolvedValueOnce(Response.json({ enabled: true }));

    render(<AdditiveSoftwarePolicyRollout onEnabled={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Review additive software policies" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByText("Second workstation")).toBeInTheDocument();
    expect(screen.getByText("Affected devices 2–2 of 2")).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenNthCalledWith(2, `${route}/preview?offset=1`, { signal: expect.any(AbortSignal) });
    fireEvent.click(screen.getByRole("button", { name: "Enable additive software policies" }));
    expect(fetchWithAuth).toHaveBeenNthCalledWith(3, `${route}/enable`, {
      method: "POST",
      body: JSON.stringify({ previewToken: "preview-2" }),
    });
  });

  it("does not allow activation with an older page after the next page fails", async () => {
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(Response.json({ ...preview, sampleLimit: 1, nextOffset: 1 }))
      .mockResolvedValueOnce(Response.json({ error: "Preview unavailable" }, { status: 503 }));

    render(<AdditiveSoftwarePolicyRollout onEnabled={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Review additive software policies" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("button", { name: "Reload preview" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable additive software policies" })).toBeNull();
  });

  it("requires a fresh preview if the impact changes while paging", async () => {
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(Response.json({ ...preview, sampleLimit: 1, nextOffset: 1 }))
      .mockResolvedValueOnce(Response.json({ ...preview, previewVersion: "fingerprint-2" }));

    render(<AdditiveSoftwarePolicyRollout onEnabled={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Review additive software policies" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("button", { name: "Reload preview" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable additive software policies" })).toBeNull();
  });

  it("omits the rollout when the administrator lacks a required permission", () => {
    auth.allowed = false;
    render(<AdditiveSoftwarePolicyRollout onEnabled={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Review additive software policies" })).toBeNull();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});
