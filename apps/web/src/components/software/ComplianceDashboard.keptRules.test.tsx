/**
 * A save from the policy editor sends no list of rules that the person did not
 * edit: the server keeps a list that a request leaves out, as it is stored.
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
  const actual = await vi.importActual<typeof import("@/lib/authScope")>("@/lib/authScope");
  return { ...actual, getJwtClaims: () => ({ scope: "organization", partnerId: "p-1", orgId: "org-1" }) };
});
vi.mock("../../stores/orgStore", () => {
  const state = { currentOrgId: "org-1", allOrgs: false, organizations: [{ id: "org-1", name: "Acme" }] };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});

import ComplianceDashboard from "./ComplianceDashboard";
import { fetchWithAuth } from "../../stores/auth";
import { findPolicy } from "./policyListTestkit";

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, statusText: "OK", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const SINCE = "2026-12-01T08:00:00.000Z";
/** As GET /software-policies/:id answers: every list, with keys that the form does not show. */
const BLOCKLIST = {
  id: "pol-1",
  name: "Standard tools",
  description: "Kept",
  orgId: "org-1",
  mode: "blocklist",
  isActive: true,
  enforceMode: true,
  rules: {
    software: [
      { name: "Zoom", vendor: "Zoom Inc", minVersion: "5.0", reason: "Old", since: SINCE, autoRemove: true },
      { name: "Tool*Box", literalName: true, catalogId: "0b1f8a52-6f0a-4c1e-9d0e-1f2a3b4c5d6e", since: SINCE },
    ],
    approved: [{ name: "Slack", vendor: "Slack Inc" }, { name: "Notes *", reason: "Used by sales" }],
    allowUnknown: false,
    executable: [{ name: "setup.exe" }],
  },
  remediationOptions: { autoUninstall: false, gracePeriod: 48, cooldownMinutes: 30 },
};
const ALLOWLIST = {
  ...BLOCKLIST,
  mode: "allowlist",
  rules: {
    software: [{ name: "Zoom", catalogId: "0b1f8a52-6f0a-4c1e-9d0e-1f2a3b4c5d6e" }, { name: "Slack", permittedOnly: true }],
    denied: [{ name: "Torrent*", since: SINCE, autoRemove: true }],
    allowUnknown: true,
    executable: [{ name: "setup.exe" }],
  },
};

type Stored = Omit<typeof BLOCKLIST, "rules"> & { rules: Record<string, unknown> };

async function openEditor(policy: Stored) {
  fetchMock.mockImplementation((url: string) => {
    if (url === "/software-policies/pol-1") return Promise.resolve(json({ data: policy }));
    if (url.startsWith("/software-policies/compliance/overview"))
      return Promise.resolve(json({ total: 0, compliant: 0, violations: 0, unknown: 0 }));
    if (url.startsWith("/software-policies?")) return Promise.resolve(json({ data: [policy] }));
    return Promise.resolve(json({ data: [] }));
  });
  render(<ComplianceDashboard />);
  fireEvent.click(await findPolicy("Standard tools"));
  await screen.findByText("Edit Software Policy");
}

async function savedBody(): Promise<Record<string, unknown> & { rules?: Record<string, unknown> }> {
  fireEvent.click(screen.getByText("Update Policy", { selector: 'button[type="submit"]' }));
  const call = () => fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "PATCH");
  await waitFor(() => expect(call()).toBeTruthy());
  return JSON.parse((call()![1] as RequestInit).body as string);
}

/**
 * What the server stores (mergeRulesUpdate): a list that the request leaves out
 * stays, but software rules without `allowUnknown` turn that option off.
 */
const afterSave = (policy: Stored, body: { rules?: Record<string, unknown> }) => ({
  ...policy.rules,
  ...((body.rules?.software as unknown[] | undefined)?.length ? { allowUnknown: false } : {}),
  ...body.rules,
});

const rename = () =>
  fireEvent.change(screen.getByLabelText("Policy Name"), { target: { value: "Renamed" } });

describe("ComplianceDashboard: a save sends no array that the person did not edit", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([["blocklist", BLOCKLIST], ["allowlist", ALLOWLIST]])(
    "only the name changes: no rules and no mode are sent, and what is stored stays (%s)",
    async (_mode, policy) => {
      await openEditor(policy);
      rename();
      const body = await savedBody();
      expect(body.name).toBe("Renamed");
      expect(body).not.toHaveProperty("rules");
      expect(body).not.toHaveProperty("mode");
      expect(JSON.stringify(afterSave(policy, body))).toBe(JSON.stringify(policy.rules));
    },
  );

  it.each([["blocklist", BLOCKLIST], ["allowlist", ALLOWLIST]])(
    "a change of the visible list sends no other list, and the mode that it was made for (%s)",
    async (mode, policy) => {
      await openEditor(policy);
      fireEvent.change(screen.getAllByPlaceholderText("Reason")[0]!, { target: { value: "New reason" } });
      const body = await savedBody();
      expect(Object.keys(body.rules!)).toEqual(mode === "allowlist" ? ["software", "allowUnknown"] : ["software"]);
      expect(body.mode).toBe(mode);
      const sent = body.rules!.software as Array<Record<string, unknown>>;
      expect(sent.map((rule) => rule.name)).toEqual((policy.rules.software as Array<{ name: string }>).map((rule) => rule.name));
      expect(sent[0]!.reason).toBe("New reason");
      for (const rule of sent) expect(rule).not.toHaveProperty("since");
      const { software: _software, ...others } = afterSave(policy, body) as Record<string, unknown>;
      const { software: _stored, ...before } = policy.rules as Record<string, unknown>;
      expect(JSON.stringify(others)).toBe(JSON.stringify(before));
    },
  );

  it("the last visible rule taken out: an empty list is sent, and the approvals stay", async () => {
    const policy = { ...BLOCKLIST, rules: { software: [{ name: "Zoom" }], approved: BLOCKLIST.rules.approved } };
    await openEditor(policy);
    fireEvent.click(screen.getByTitle("Remove rule"));
    expect((await savedBody()).rules).toEqual({ software: [] });
  });

  it("an edit that is taken back is no edit", async () => {
    await openEditor(BLOCKLIST);
    const reason = screen.getAllByPlaceholderText("Reason")[0]!;
    fireEvent.change(reason, { target: { value: "New reason" } });
    fireEvent.change(reason, { target: { value: "Old" } });
    fireEvent.click(screen.getByText("Add", { selector: "button" }));
    fireEvent.click(screen.getAllByTitle("Remove rule").at(-1)!);
    expect(await savedBody()).not.toHaveProperty("rules");
  });

  it('"Allow unknown software" alone sends no list', async () => {
    await openEditor(ALLOWLIST);
    fireEvent.click(screen.getByLabelText(/Allow unknown software/));
    const body = await savedBody();
    expect(body.rules).toEqual({ allowUnknown: false });
    // A mode without its list could turn a list that changed meanwhile into its opposite.
    expect(body).not.toHaveProperty("mode");
  });

  it("a change of mode that the form allows sends the visible list for the new mode, and no other", async () => {
    // An empty array holds no answer, so it does not fix the mode.
    const policy = { ...BLOCKLIST, rules: { ...BLOCKLIST.rules, approved: [] } };
    await openEditor(policy);
    fireEvent.change(screen.getByLabelText("Mode"), { target: { value: "audit" } });
    const body = await savedBody();
    expect(body.mode).toBe("audit");
    expect(Object.keys(body.rules!)).toEqual(["software"]);
    const sent = body.rules!.software as Array<Record<string, unknown>>;
    expect(sent.map((rule) => rule.name)).toEqual(["Zoom", "Tool*Box"]);
    for (const rule of sent) expect(rule).not.toHaveProperty("autoRemove");
  });

  it("a policy with approvals opens with its mode fixed", async () => {
    await openEditor(BLOCKLIST);
    expect(screen.getByTestId("policy-approved-rules-note")).toHaveTextContent("2 approved titles");
    expect(screen.getByRole("option", { name: "Allowlist" })).toBeDisabled();
  });

  it.each([[{ approved: [{ name: "Slack" }] }, "blocklist"], [{ denied: [{ name: "Torrent*" }] }, "allowlist"]])(
    "a policy that stores %j and no software list opens without a rule and can be saved",
    async (rules, mode) => {
      await openEditor({ ...BLOCKLIST, mode, rules });
      expect(screen.queryByPlaceholderText("Reason")).not.toBeInTheDocument();
      rename();
      expect(await savedBody()).not.toHaveProperty("rules");
    },
  );

  it.each([[{}], [{ approved: [], denied: [] }]])(
    "a policy that stores %j opens with one blank rule",
    async (rules) => {
      await openEditor({ ...BLOCKLIST, rules });
      expect(screen.getAllByPlaceholderText("Reason")).toHaveLength(1);
    },
  );
});

describe("ComplianceDashboard: the description", () => {
  beforeEach(() => vi.clearAllMocks());
  const description = () => screen.getByLabelText("Description");

  it("an edit that empties it sends the empty text", async () => {
    await openEditor(BLOCKLIST);
    expect(description()).toHaveValue("Kept");
    fireEvent.change(description(), { target: { value: "" } });
    expect((await savedBody()).description).toBe("");
  });

  it("an edit sends the text as it is", async () => {
    await openEditor(BLOCKLIST);
    fireEvent.change(description(), { target: { value: "New text" } });
    expect((await savedBody()).description).toBe("New text");
  });

  it("a new policy without one sends none", async () => {
    await openEditor(BLOCKLIST);
    fireEvent.click(screen.getByText("Cancel", { selector: "button" }));
    fireEvent.click(screen.getByText("Create Policy", { selector: "button" }));
    fireEvent.change(await screen.findByLabelText("Policy Name"), { target: { value: "New" } });
    fireEvent.change(screen.getAllByPlaceholderText("Software name *")[0]!, { target: { value: "Zoom" } });
    fireEvent.click(screen.getByText("Create Policy", { selector: 'button[type="submit"]' }));
    const call = () => fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === "POST");
    await waitFor(() => expect(call()).toBeTruthy());
    expect(JSON.parse((call()![1] as RequestInit).body as string)).not.toHaveProperty("description");
  });
});
