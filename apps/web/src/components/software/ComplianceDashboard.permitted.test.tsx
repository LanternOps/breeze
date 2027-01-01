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
  name: "Approved Tools",
  orgId: "org-1",
  mode: "allowlist" as const,
  isActive: true,
  enforceMode: false,
  rules: {
    software: [
      { name: "Tool*Box", vendor: "Acme Tools", permittedOnly: true, literalName: true },
      { name: "Plain App", vendor: "Acme Tools" },
    ],
    allowUnknown: false,
  },
};

type Rule = { name: string; permittedOnly?: boolean; literalName?: boolean };

function mockEndpoints() {
  fetchMock.mockImplementation((url: string) => {
    if (url === "/software-policies/pol-1")
      return Promise.resolve(json({ data: POLICY }));
    if (url.startsWith("/software-policies/compliance/overview"))
      return Promise.resolve(json(OVERVIEW));
    if (url.startsWith("/software-policies/violations"))
      return Promise.resolve(json({ data: [] }));
    if (url.startsWith("/software-policies?"))
      return Promise.resolve(json({ data: [POLICY] }));
    return Promise.resolve(json({ data: [] }));
  });
}

async function openEditor() {
  render(<ComplianceDashboard />);
  await waitFor(() =>
    expect(policyTable().getByText("Approved Tools")).toBeInTheDocument(),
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

async function savedRules(): Promise<Rule[]> {
  await waitFor(() =>
    expect(
      fetchMock.mock.calls.find(
        (c) =>
          c[0] === "/software-policies/pol-1" &&
          ["PATCH", "PUT"].includes((c[1] as RequestInit)?.method ?? ""),
      ),
    ).toBeTruthy(),
  );
  const call = fetchMock.mock.calls.find(
    (c) =>
      c[0] === "/software-policies/pol-1" &&
      ["PATCH", "PUT"].includes((c[1] as RequestInit)?.method ?? ""),
  )!;
  return JSON.parse((call[1] as RequestInit).body as string).rules.software;
}

describe("ComplianceDashboard: permitted-only rule flags", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEndpoints();
  });

  it("editing an allowlist policy keeps permittedOnly and literalName on save", async () => {
    await openEditor();
    expect(screen.getByTestId("policy-rule-permitted-0")).toBeChecked();
    expect(screen.getByTestId("policy-rule-permitted-1")).not.toBeChecked();
    fireEvent.change(screen.getAllByPlaceholderText("Reason")[0]!, { target: { value: "Checked" } });
    save();
    const rules = await savedRules();
    expect(rules[0]).toMatchObject({
      name: "Tool*Box",
      permittedOnly: true,
      literalName: true,
    });
    expect(rules[1].name).toBe("Plain App");
    expect(rules[1].permittedOnly).toBeUndefined();
    expect(rules[1].literalName).toBeUndefined();
  });

  it("unticking permittedOnly drops it from the request", async () => {
    await openEditor();
    fireEvent.click(screen.getByTestId("policy-rule-permitted-0"));
    expect(screen.getByTestId("policy-rule-permitted-0")).not.toBeChecked();
    save();
    const rules = await savedRules();
    expect(rules[0].permittedOnly).toBeUndefined();
    expect(rules[0].literalName).toBe(true);
  });

  it("a blocklist policy never sends permittedOnly", async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Mode"), {
      target: { value: "blocklist" },
    });
    save();
    const rules = await savedRules();
    expect(rules).toHaveLength(2);
    for (const rule of rules) expect(rule.permittedOnly).toBeUndefined();
  });
});
