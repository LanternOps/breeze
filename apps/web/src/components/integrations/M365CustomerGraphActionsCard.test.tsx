import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import M365CustomerGraphActionsCard, { M365_CUSTOMER_GRAPH_ACTIONS_CALLBACK_RESULTS } from "./M365CustomerGraphActionsCard";
import { fetchWithAuth } from "../../stores/auth";
import { runAction } from "../../lib/runAction";
import { navigateTo, navigateToMicrosoftLogin } from "@/lib/navigation";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { showToast } from "../shared/Toast";

const state = vi.hoisted(() => ({
  currentOrgId: "11111111-1111-4111-8111-111111111111" as string | null,
  jwtScope: "partner" as "partner" | "organization" | null,
  jwtOrgId: null as string | null,
  canWrite: true,
  successMessages: [] as string[],
  errorMessages: [] as string[],
}));

vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
}));

vi.mock("../../stores/orgStore", () => ({
  useOrgStore: vi.fn((selector: (value: { currentOrgId: string | null }) => unknown) =>
    selector({ currentOrgId: state.currentOrgId }),
  ),
}));

vi.mock("../../lib/authScope", () => ({
  getJwtClaims: vi.fn(() => ({
    scope: state.jwtScope,
    orgId: state.jwtOrgId,
    partnerId: null,
  })),
  useJwtClaims: () => ({ status: "resolved", claims: { scope: state.jwtScope, orgId: state.jwtOrgId, partnerId: null } }),
}));

vi.mock("../../lib/permissions", () => ({
  usePermissions: vi.fn(() => ({
    permissions: state.canWrite
      ? [{ resource: "organizations", action: "write" }]
      : [],
    can: (resource: string, action: string) =>
      state.canWrite && resource === "organizations" && action === "write",
  })),
}));

vi.mock("../../lib/runAction", () => ({
  runAction: vi.fn(async (options: {
    request: () => Promise<Response>;
    parseSuccess?: (value: unknown) => unknown;
    successMessage?: string | ((value: unknown) => string);
    errorFallback: string;
  }) => {
    let response: Response;
    try {
      response = await options.request();
    } catch (error) {
      state.errorMessages.push(options.errorFallback);
      throw error;
    }
    const value = await response.json().catch(() => null);
    if (!response.ok) {
      state.errorMessages.push(options.errorFallback);
      throw new Error("request failed");
    }
    let result: unknown;
    try {
      result = options.parseSuccess ? options.parseSuccess(value) : value;
    } catch (error) {
      state.errorMessages.push(options.errorFallback);
      throw error;
    }
    if (options.successMessage) {
      const message = typeof options.successMessage === "function"
        ? options.successMessage(result)
        : options.successMessage;
      if (message) state.successMessages.push(message);
    }
    return result;
  }),
  handleActionError: vi.fn(),
}));

vi.mock("@/lib/navigation", () => ({ navigateTo: vi.fn(), navigateToMicrosoftLogin: vi.fn() }));

vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

vi.mock("@/lib/dateTimeFormat", () => ({
  formatDateTime: vi.fn((value: string) => `formatted ${value}`),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const runActionMock = vi.mocked(runAction);
const navigateToMock = vi.mocked(navigateTo);
const navigateToMicrosoftLoginMock = vi.mocked(navigateToMicrosoftLogin);
const formatDateTimeMock = vi.mocked(formatDateTime);
const showToastMock = vi.mocked(showToast);

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const CONNECTION_ID = "33333333-3333-4333-8333-333333333333";
const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000";
const REQUIRED_GRANTS = [
  ["741f803b-c850-494e-b5df-cde7c675a1ca", "User.ReadWrite.All"],
  ["cc117bb9-00cf-4eb8-b580-ea2a878fe8f7", "User-PasswordProfile.ReadWrite.All"],
  ["77f3a031-c388-4f99-b373-dc68676a979e", "User.RevokeSessions.All"],
  ["dbaae8cf-10b5-4b86-a4a1-f871c94c6695", "GroupMember.ReadWrite.All"],
  ["5b07b0dd-2377-4e44-a38d-703f09a0dc3c", "DeviceManagementManagedDevices.PrivilegedOperations.All"],
  ["6931bccd-447a-43d1-b442-00a195474933", "MailboxSettings.ReadWrite"],
  ["498476ce-e0fe-48b0-b801-37ba7e2685c6", "Organization.Read.All"],
].map(([appRoleId, value]) => ({
  resourceApplicationId: GRAPH_APP_ID,
  appRoleId,
  value,
}));
const PRE_W05_GRANTS = REQUIRED_GRANTS.slice(0, 2);
const NEW_GRANTS = REQUIRED_GRANTS.slice(2);

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    profile: {
      id: "customer-graph-actions",
      displayName: "Customer Graph Actions",
      manifestVersion: 3,
      requiredGrants: REQUIRED_GRANTS,
    },
    onboardingEnabled: true,
    connection: null,
    ...overrides,
  };
}

function connection(overrides: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID,
    tenantId: "44444444-4444-4444-8444-444444444444",
    clientId: "55555555-5555-4555-8555-555555555555",
    displayName: "Northwind Tenant",
    status: "active",
    grantHealth: "active",
    manifestVersion: 3,
    currentManifestVersion: 3,
    observedGrants: REQUIRED_GRANTS,
    missingGrants: [],
    unexpectedGrants: [],
    grantsVerifiedAt: "2026-07-14T18:00:00.000Z",
    lastVerifiedAt: "2026-07-14T18:01:00.000Z",
    lastErrorCode: null,
    ...overrides,
  };
}

function makeResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  const body = JSON.stringify(payload);
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Error",
    json: vi.fn().mockResolvedValue(payload),
    text: vi.fn().mockResolvedValue(body),
    headers: new Headers({ "content-type": "application/json" }),
  } as unknown as Response;
}

describe("M365CustomerGraphActionsCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.currentOrgId = ORG_A;
    state.jwtScope = "partner";
    state.jwtOrgId = null;
    state.canWrite = true;
    state.successMessages = [];
    state.errorMessages = [];
  });

  it("renders the exact seven fixed action permissions for an empty envelope", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope()));

    render(<M365CustomerGraphActionsCard />);

    expect(
      await screen.findByRole("heading", { name: /Admin actions/ }),
    ).toBeInTheDocument();
    for (const grant of REQUIRED_GRANTS) {
      expect(screen.getByText(grant.value)).toBeInTheDocument();
    }
    expect(screen.getAllByTestId("required-grant")).toHaveLength(7);
    expect(screen.getByRole("button", { name: "Grant admin actions…" })).toBeEnabled();
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(fetchWithAuthMock).toHaveBeenCalledWith(
      `/m365/customer-graph-actions/connections?orgId=${ORG_A}`,
    );
  });

  it("collapses to a calm status line when onboarding is off and nothing is connected", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ onboardingEnabled: false, connection: null })),
    );

    render(<M365CustomerGraphActionsCard />);

    const status = await screen.findByText("Not available on this Breeze instance yet.");
    expect(status).not.toHaveAttribute("role", "alert");
    const card = screen.getByRole("region", { name: /Admin actions/ });
    expect(card).toHaveAttribute("aria-describedby", status.id);
    expect(screen.queryByTestId("required-grant")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Grant admin actions…" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Customer Graph Actions onboarding is not enabled for this organization."),
    ).not.toBeInTheDocument();
  });

  it("says the org is not enabled, not the instance, for org_not_enabled (#9319)", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ onboardingEnabled: false, onboardingAvailability: "org_not_enabled", connection: null })),
    );

    render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByText(
      "Not enabled for this organization yet. Ask your Breeze administrator to enable it.",
    )).toBeInTheDocument();
    expect(screen.queryByText("Not available on this Breeze instance yet.")).not.toBeInTheDocument();
  });

  it("keeps connection management when onboarding is off but a connection exists", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ onboardingEnabled: false, connection: connection() })),
    );

    render(<M365CustomerGraphActionsCard />);

    expect(
      await screen.findByText(
        "Customer Graph Actions onboarding is not enabled for this organization.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Not available on this Breeze instance yet.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disconnect from Breeze" })).toBeInTheDocument();
    expect(screen.getAllByTestId("required-grant").length).toBeGreaterThan(0);
  });

  it("fails closed for an unknown status without rendering the Connect button", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "connected" }) })),
    );

    render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Connection details are unavailable.",
    );
    expect(screen.queryByRole("button", { name: "Grant admin actions…" })).not.toBeInTheDocument();
  });

  it("fails closed when a canonical manifest assignment is substituted", async () => {
    const substituted = REQUIRED_GRANTS.map((grant, index) =>
      index === 0
        ? {
            resourceApplicationId: grant.resourceApplicationId,
            appRoleId: "77777777-7777-4777-8777-777777777777",
            value: "Directory.ReadWrite.All",
          }
        : grant,
    );
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ profile: { ...envelope().profile, requiredGrants: substituted } })),
    );

    render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Connection details are unavailable.",
    );
    expect(screen.queryByText("Directory.ReadWrite.All")).not.toBeInTheDocument();
  });

  it("shows tenant, manifest, grant groups, and formatted verification timestamps", async () => {
    const missing = REQUIRED_GRANTS[0];
    const unexpected = {
      resourceApplicationId: GRAPH_APP_ID,
      appRoleId: "66666666-6666-4666-8666-666666666666",
      value: "Directory.ReadWrite.All",
    };
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({
        connection: connection({
          status: "degraded",
          observedGrants: REQUIRED_GRANTS.slice(1).concat(unexpected),
          missingGrants: [missing],
          unexpectedGrants: [unexpected],
        }),
      })),
    );

    render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByText("Northwind Tenant")).toBeInTheDocument();
    expect(screen.getByText("Manifest version 3")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Required permissions" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Observed permissions" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Missing permissions" })).toBeInTheDocument();
    const warning = screen.getByRole("alert");
    expect(warning).toHaveAccessibleName("Unexpected permissions detected");
    expect(warning).toHaveTextContent("Directory.ReadWrite.All");
    expect(formatDateTimeMock).toHaveBeenCalledWith("2026-07-14T18:00:00.000Z");
  });

  it("localizes a known stable code and never renders raw or unknown codes", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({
        status: "degraded",
        lastErrorCode: "admin_role_required",
      }) })),
    );
    const { unmount } = render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByText("A Global Administrator or Privileged Role Administrator must grant consent.")).toBeInTheDocument();
    expect(screen.queryByText("admin_role_required")).not.toBeInTheDocument();
    unmount();

    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({
        status: "degraded",
        lastErrorCode: "provider-secret-detail",
      }) })),
    );
    render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByText("Verification needs attention. Retest the connection or start consent again.")).toBeInTheDocument();
    expect(screen.queryByText("provider-secret-detail")).not.toBeInTheDocument();
  });

  it("localizes a Conditional Access block from the callback and from the stored error code", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({
        status: "pending-consent",
        lastErrorCode: "conditional_access_blocked",
      }) })),
    );
    render(<M365CustomerGraphActionsCard callbackResult="conditional_access_blocked" />);

    expect(await screen.findAllByText("Microsoft blocked this sign-in: the tenant's Conditional Access policy interrupted it (for example a device check). Try again from a browser the tenant trusts, or ask the tenant admin.")).not.toHaveLength(0);
    expect(screen.queryByText("conditional_access_blocked")).not.toBeInTheDocument();
  });

  it("localizes a generic Microsoft provider error from the callback and stored error code", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({
        status: "pending-consent",
        lastErrorCode: "consent_provider_error",
      }) })),
    );
    render(<M365CustomerGraphActionsCard callbackResult="consent_provider_error" />);

    expect(await screen.findAllByText("Microsoft returned an error during sign-in. Try again; if it repeats, check the tenant's sign-in logs.")).not.toHaveLength(0);
    expect(screen.queryByText("consent_provider_error")).not.toBeInTheDocument();
  });

  it("accepts user_consent_blocked as a callback result and localizes it as a stored code (#9322)", async () => {
    expect(M365_CUSTOMER_GRAPH_ACTIONS_CALLBACK_RESULTS).toContain("user_consent_blocked");
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({
        status: "pending-consent",
        lastErrorCode: "user_consent_blocked",
      }) })),
    );
    // No callback banner: the stored code alone must resolve to the copy.
    render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByText("Your organization requires an administrator to approve sign-in to this app. Sign in with a Global Administrator, or approve it in Entra → Enterprise applications → Admin consent requests.")).toBeInTheDocument();
    expect(screen.queryByText("user_consent_blocked")).not.toBeInTheDocument();
  });

  it("starts consent through runAction and navigates only to the validated Microsoft URL", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope()))
      .mockResolvedValueOnce(makeResponse({ adminConsentUrl: "https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=server-owned" }));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Grant admin actions…" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to Microsoft" }));

    await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
    expect(fetchWithAuthMock).toHaveBeenNthCalledWith(
      2,
      `/m365/customer-graph-actions/connections/consent?orgId=${ORG_A}`,
      { method: "POST" },
    );
    // #11572: the hand-off to Microsoft must go through the origin-pinned
    // external helper. `navigateTo` accepts same-origin paths only and sends
    // anything else to "/" — the dashboard — so Microsoft was never reached.
    expect(navigateToMicrosoftLoginMock).toHaveBeenCalledWith(
      "https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=server-owned",
    );
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it("rejects a non-Microsoft consent URL returned by the server", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope()))
      .mockResolvedValueOnce(makeResponse({ adminConsentUrl: "https://evil.example/consent" }));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Grant admin actions…" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to Microsoft" }));

    await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
    expect(navigateToMicrosoftLoginMock).not.toHaveBeenCalled();
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it("surfaces an error through runAction on an HTTP failure body", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope()))
      .mockResolvedValueOnce(makeResponse({ error: "boom" }, false, 500));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Grant admin actions…" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to Microsoft" }));

    await waitFor(() => expect(state.errorMessages).toEqual(["Consent could not be started."]));
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it("retests through runAction against the actions path and reloads", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection() })))
      .mockResolvedValueOnce(makeResponse({ connection: connection() }))
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection() })));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Retest" }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
    expect(fetchWithAuthMock).toHaveBeenNthCalledWith(
      2,
      `/m365/customer-graph-actions/connections/${CONNECTION_ID}/retest?orgId=${ORG_A}`,
      { method: "POST" },
    );
  });

  it("toasts success only when the retest leaves the connection active", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection() })))
      .mockResolvedValueOnce(makeResponse({ connection: connection() }))
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection() })));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Retest" }));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
    expect(state.successMessages).toEqual(["Connection retest completed."]);
    expect(showToastMock).not.toHaveBeenCalled();
  });

  // #12085: a retest that comes back degraded must not read as success.
  it("warns with the specific reason when the retest leaves the connection degraded", async () => {
    const degraded = connection({
      status: "degraded",
      grantHealth: "degraded",
      observedGrants: [],
      grantsVerifiedAt: null,
      lastErrorCode: "grant_reconciliation_unavailable",
    });
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection({ status: "degraded" }) })))
      .mockResolvedValueOnce(makeResponse({ connection: degraded }))
      .mockResolvedValueOnce(makeResponse(envelope({ connection: degraded })));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Retest" }));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    expect(state.successMessages).toEqual([]);
    expect(showToastMock).toHaveBeenCalledWith({
      type: "warning",
      message: "Retest finished, but the connection still needs attention.",
      detail: expect.stringMatching(/can't read which permissions/),
    });
  });

  it("warns when the retest keeps an active row on an older manifest", async () => {
    const stale = connection({ manifestVersion: 2, grantHealth: "manifest-stale", lastErrorCode: "manifest_stale" });
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope({ connection: stale })))
      .mockResolvedValueOnce(makeResponse({ connection: stale }))
      .mockResolvedValueOnce(makeResponse(envelope({ connection: stale })));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Retest" }));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledTimes(1));
    expect(state.successMessages).toEqual([]);
    expect(showToastMock).toHaveBeenCalledWith({
      type: "warning",
      message: "Retest finished, but the connection still needs attention.",
      detail: "The granted permissions use an older manifest. Grant consent again.",
    });
  });

  it("explains grant_reconciliation_unavailable instead of the generic attention copy", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({
        connection: connection({
          status: "degraded",
          grantHealth: "degraded",
          observedGrants: [],
          grantsVerifiedAt: null,
          lastErrorCode: "grant_reconciliation_unavailable",
        }),
      })),
    );

    render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByText(/can't read which permissions/)).toBeInTheDocument();
    expect(screen.queryByText("Verification needs attention. Retest the connection or start consent again.")).not.toBeInTheDocument();
  });

  // #12085: without Application.Read.All the executor verifies only the
  // Microsoft Graph roles in its token; the card says so plainly. It must not
  // tell the admin to grant Application.Read.All: the exact-set check reports
  // that extra permission as unexpected, so the hint could never work.
  it("explains graph_token_only verification on an active connection", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ grantReconciliationMode: "graph_token_only" }) })),
    );

    render(<M365CustomerGraphActionsCard />);

    const note = await screen.findByTestId("m365-actions-graph-token-only");
    expect(note).toHaveTextContent(
      "Graph permissions verified. Permissions on other Microsoft resources could not be checked. Do not grant extra permissions to fix this: any permission outside the required set is reported as unexpected.",
    );
    expect(note).not.toHaveTextContent("Application.Read.All");
  });

  it("shows no partial-verification note in exact mode or when the API omits the mode", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ grantReconciliationMode: "exact" }) })),
    );
    const { unmount } = render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByText("Northwind Tenant")).toBeInTheDocument();
    expect(screen.queryByTestId("m365-actions-graph-token-only")).not.toBeInTheDocument();
    unmount();

    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: connection() })));
    render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByText("Northwind Tenant")).toBeInTheDocument();
    expect(screen.queryByTestId("m365-actions-graph-token-only")).not.toBeInTheDocument();
  });

  it("fails closed on an unknown reconciliation mode", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ grantReconciliationMode: "partial" }) })),
    );
    render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByRole("heading", { name: /Admin actions/ })).toBeInTheDocument();
    expect(screen.queryByText("Northwind Tenant")).not.toBeInTheDocument();
  });

  it("names an unresolved extra Graph role (null appRoleId) by its value in the unexpected list", async () => {
    const extra = { resourceApplicationId: GRAPH_APP_ID, appRoleId: null, value: "Directory.ReadWrite.All" };
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({
        connection: connection({
          status: "degraded",
          grantHealth: "unexpected",
          grantReconciliationMode: "graph_token_only",
          observedGrants: [...REQUIRED_GRANTS, extra],
          unexpectedGrants: [extra],
          lastErrorCode: "grant_unexpected",
        }),
      })),
    );

    render(<M365CustomerGraphActionsCard />);

    const alert = await screen.findByRole("alert", { name: /./ });
    expect(alert).toHaveTextContent("Directory.ReadWrite.All");
  });

  it("warns and disconnects through runAction against the actions path", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection() })))
      .mockResolvedValueOnce(makeResponse({ connection: connection({ status: "revoked" }) }))
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection({ status: "revoked" }) })));

    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect from Breeze" }));
    const question = await screen.findByTestId("m365-actions-disconnect-dialog");
    expect(question).toHaveTextContent("Customer Graph Actions: disconnect Northwind Tenant from Breeze?");
    expect(question).toHaveTextContent(
      "Disconnecting stops Breeze from using this connection. Microsoft tenant-wide consent remains until a customer administrator removes it in Microsoft Entra.",
    );
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("m365-actions-disconnect-confirm"));

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(3));
    expect(runActionMock).toHaveBeenCalledTimes(1);
    expect(fetchWithAuthMock).toHaveBeenNthCalledWith(
      2,
      `/m365/customer-graph-actions/connections/${CONNECTION_ID}/disconnect?orgId=${ORG_A}`,
      { method: "POST" },
    );
  });

  it("sends nothing when the disconnect question is cancelled", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: connection() })));
    render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect from Breeze" }));
    await screen.findByTestId("m365-actions-disconnect-dialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("m365-actions-disconnect-dialog")).not.toBeInTheDocument();
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it("drops the disconnect question when the organization changes under it", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: connection() })));
    const view = render(<M365CustomerGraphActionsCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect from Breeze" }));
    await screen.findByTestId("m365-actions-disconnect-dialog");
    state.currentOrgId = ORG_B;
    view.rerender(<M365CustomerGraphActionsCard />);
    await screen.findByRole("button", { name: "Disconnect from Breeze" });
    expect(screen.queryByTestId("m365-actions-disconnect-dialog")).not.toBeInTheDocument();
  });

  it("disables every mutation without organizations:write", async () => {
    state.canWrite = false;
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "degraded" }) })),
    );

    render(<M365CustomerGraphActionsCard />);

    expect(await screen.findByRole("button", { name: "Re-consent" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retest" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Disconnect from Breeze" })).toBeDisabled();
  });

  it("clears Org A metadata immediately when the subscribed organization changes", async () => {
    let resolvePending!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolvePending = resolve; });
    fetchWithAuthMock
      .mockResolvedValueOnce(makeResponse(envelope({ connection: connection() })))
      .mockReturnValueOnce(pending);
    const view = render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByText("Northwind Tenant")).toBeInTheDocument();

    state.currentOrgId = ORG_B;
    view.rerender(<M365CustomerGraphActionsCard />);

    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/m365/customer-graph-actions/connections?orgId=${ORG_B}`,
      ),
    );
    expect(screen.queryByText("Northwind Tenant")).not.toBeInTheDocument();
    resolvePending(makeResponse(envelope()));
  });
  describe("admin-actions pre-flight", () => {
    it("does not redirect from the grant button; it opens an inline pre-flight and focuses its heading", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope()));
      render(<M365CustomerGraphActionsCard consentTarget="Contoso Ltd" />);

      const trigger = await screen.findByRole("button", { name: "Grant admin actions…" });
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(trigger);

      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      expect(runActionMock).not.toHaveBeenCalled();
      expect(navigateToMock).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      const preflight = screen.getByTestId("m365-actions-preflight");
      const heading = screen.getByRole("heading", { name: "Before you continue to Microsoft" });
      expect(preflight).toContainElement(heading);
      await waitFor(() => expect(heading).toHaveFocus());
      expect(preflight).toHaveTextContent("Reset user passwords");
      expect(preflight).toHaveTextContent("Disable user sign-in");
      expect(preflight).toHaveTextContent(
        "You must be signed in to Microsoft as a Global Administrator (or Privileged Role Administrator) for Contoso Ltd.",
      );
      expect(preflight).toHaveTextContent(
        "To revoke access later, disconnect here or remove the Breeze enterprise application in Microsoft Entra.",
      );
      // Identity-first (W03): the pre-flight walks through all four steps.
      expect(preflight).toHaveTextContent("Breeze verifies who you are and which tenant you belong to.");
      expect(preflight).toHaveTextContent("Confirm in Breeze that this is the customer's tenant, not your own.");
      expect(preflight).toHaveTextContent("Approve Breeze's permissions for that tenant on Microsoft's consent screen.");
      expect(preflight).toHaveTextContent("Breeze checks its access to that tenant before connecting it.");
    });

    it("continues to the existing consent request only from the pre-flight", async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse(envelope()))
        .mockResolvedValueOnce(makeResponse({ adminConsentUrl: "https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=server-owned" }));
      render(<M365CustomerGraphActionsCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Grant admin actions…" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue to Microsoft" }));

      await waitFor(() => expect(navigateToMicrosoftLoginMock).toHaveBeenCalledTimes(1));
      expect(navigateToMock).not.toHaveBeenCalled();
      expect(fetchWithAuthMock).toHaveBeenNthCalledWith(
        2,
        `/m365/customer-graph-actions/connections/consent?orgId=${ORG_A}`,
        { method: "POST" },
      );
    });

    it("closes on Cancel and returns focus to the trigger", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope()));
      render(<M365CustomerGraphActionsCard />);
      const trigger = await screen.findByRole("button", { name: "Grant admin actions…" });
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByTestId("m365-actions-preflight")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(runActionMock).not.toHaveBeenCalled();
    });

    it("closes on Escape and returns focus to the trigger", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope()));
      render(<M365CustomerGraphActionsCard />);
      const trigger = await screen.findByRole("button", { name: "Grant admin actions…" });
      fireEvent.click(trigger);
      const heading = screen.getByRole("heading", { name: "Before you continue to Microsoft" });
      fireEvent.keyDown(heading, { key: "Escape" });
      expect(screen.queryByTestId("m365-actions-preflight")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      expect(runActionMock).not.toHaveBeenCalled();
    });

    it("routes re-consent for an existing connection through the same pre-flight", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: connection() })));
      render(<M365CustomerGraphActionsCard />);
      fireEvent.click(await screen.findByRole("button", { name: "Re-consent" }));
      expect(screen.getByTestId("m365-actions-preflight")).toHaveTextContent(
        "for Northwind Tenant.",
      );
      expect(runActionMock).not.toHaveBeenCalled();
    });

    it("re-consent continues to Microsoft, not the dashboard (#11572)", async () => {
      const consentUrl = "https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=server-owned";
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse(envelope({ connection: connection() })))
        .mockResolvedValueOnce(makeResponse({ adminConsentUrl: consentUrl }));
      render(<M365CustomerGraphActionsCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Re-consent" }));
      fireEvent.click(screen.getByRole("button", { name: "Continue to Microsoft" }));

      await waitFor(() => expect(navigateToMicrosoftLoginMock).toHaveBeenCalledWith(consentUrl));
      expect(navigateToMock).not.toHaveBeenCalled();
      expect(fetchWithAuthMock).toHaveBeenNthCalledWith(
        2,
        `/m365/customer-graph-actions/connections/consent?orgId=${ORG_A}`,
        { method: "POST" },
      );
    });
  });

  it("keeps the Microsoft permission names behind a disclosure", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope()));
    render(<M365CustomerGraphActionsCard />);
    const grant = (await screen.findAllByTestId("required-grant"))[0]!;
    expect(grant).not.toBeVisible();
    fireEvent.click(screen.getByText("Show Microsoft permissions"));
    expect(grant).toBeVisible();
  });

  it("uses a distinct, secondary treatment from the Read step", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope()));
    render(<M365CustomerGraphActionsCard />);
    const trigger = await screen.findByRole("button", { name: "Grant admin actions…" });
    expect(trigger).not.toHaveClass("bg-primary");
    expect(screen.getByTestId("m365-actions-step-icon")).toBeInTheDocument();
  });

  it("warns that AI lookups need Read access only when Read is not connected", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope()));
    const view = render(<M365CustomerGraphActionsCard readConnected={false} />);
    const note = await screen.findByTestId("m365-actions-read-note");
    expect(note).toHaveTextContent("AI lookups and reports need Read access (step 1).");
    expect(note.className).toMatch(/warning/);

    view.rerender(<M365CustomerGraphActionsCard readConnected />);
    expect(screen.queryByTestId("m365-actions-read-note")).not.toBeInTheDocument();
  });
});

describe("M365CustomerGraphActionsCard — identity-first consent (W03)", () => {
  it("accepts confirm-tenant as a callback result so the page passes it through", () => {
    expect(M365_CUSTOMER_GRAPH_ACTIONS_CALLBACK_RESULTS).toContain("confirm-tenant");
  });

  const TENANT = "99999999-9999-4999-8999-999999999999";
  const CONSENT_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/authorize?state=fresh`;

  beforeEach(() => {
    vi.clearAllMocks();
    state.currentOrgId = ORG_A;
    state.jwtScope = "partner";
    state.jwtOrgId = null;
    state.canWrite = true;
    state.successMessages = [];
    state.errorMessages = [];
  });

  function route(map: Record<string, Response>) {
    fetchWithAuthMock.mockImplementation((async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url}`;
      const found = map[key];
      if (!found) throw new Error(`unexpected ${key}`);
      return found;
    }) as typeof fetchWithAuth);
  }

  it("on #m365/customer-graph-actions/confirm-tenant shows the verified tenant and continues via runAction", async () => {
    route({
      [`GET /m365/customer-graph-actions/connections?orgId=${ORG_A}`]: makeResponse(envelope({ connection: null })),
      [`GET /m365/customer-graph-actions/connections/consent/pending?orgId=${ORG_A}`]: makeResponse({
        tenantId: TENANT, administratorUsername: "admin@customer.example", expiresAt: "2026-10-03T12:10:00.000Z",
      }),
      [`POST /m365/customer-graph-actions/connections/consent/continue?orgId=${ORG_A}`]: makeResponse({ adminConsentUrl: CONSENT_URL }),
    });

    render(<M365CustomerGraphActionsCard callbackResult="confirm-tenant" />);

    const panel = await screen.findByTestId("m365-actions-confirm-tenant");
    await waitFor(() => expect(panel).toHaveTextContent(TENANT));
    expect(panel).toHaveTextContent("admin@customer.example");
    // The interstitial is not an error: no error-callback copy for it.
    expect(screen.queryByText(/errors\.confirm-tenant/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue to Microsoft consent" }));
    await waitFor(() => expect(navigateToMicrosoftLoginMock).toHaveBeenCalledWith(CONSENT_URL));
    expect(runActionMock).toHaveBeenCalledTimes(1);
  });

  it("confirm-tenant with no pending confirmation shows the expired copy", async () => {
    route({
      [`GET /m365/customer-graph-actions/connections?orgId=${ORG_A}`]: makeResponse(envelope({ connection: null })),
      [`GET /m365/customer-graph-actions/connections/consent/pending?orgId=${ORG_A}`]: makeResponse({ error: "Connection not found" }, false, 404),
    });

    render(<M365CustomerGraphActionsCard callbackResult="confirm-tenant" />);

    expect(await screen.findByText("This confirmation expired or was already used. Start consent again.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue to Microsoft consent" })).not.toBeInTheDocument();
  });

  it("cancel on the confirm screen reloads the card and shows the cancelled state", async () => {
    route({
      [`GET /m365/customer-graph-actions/connections?orgId=${ORG_A}`]: makeResponse(envelope({ connection: null })),
      [`GET /m365/customer-graph-actions/connections/consent/pending?orgId=${ORG_A}`]: makeResponse({
        tenantId: TENANT, administratorUsername: null, expiresAt: "2026-10-03T12:10:00.000Z",
      }),
      [`POST /m365/customer-graph-actions/connections/consent/cancel?orgId=${ORG_A}`]: makeResponse({ connection: {} }),
    });

    render(<M365CustomerGraphActionsCard callbackResult="confirm-tenant" />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel, wrong tenant" }));
    expect(await screen.findByText(/Cancelled\. Nothing was connected\./)).toBeInTheDocument();
    expect(navigateToMicrosoftLoginMock).not.toHaveBeenCalled();
    const listCalls = fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith("/m365/customer-graph-actions/connections?orgId="));
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
  });

  describe("permission profile v3 upgrade notice", () => {
    const staleConnection = (overrides: Record<string, unknown> = {}) => connection({
      manifestVersion: 2,
      currentManifestVersion: 3,
      grantHealth: "manifest-stale",
      observedGrants: PRE_W05_GRANTS,
      missingGrants: NEW_GRANTS,
      lastErrorCode: "manifest_stale",
      ...overrides,
    });

    it("shows the upgrade notice with one translated purpose line per new role", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: staleConnection() })));

      render(<M365CustomerGraphActionsCard />);

      expect(await screen.findByTestId("m365-actions-upgrade-notice")).toBeInTheDocument();
      const purposes = screen.getAllByTestId("m365-actions-v2-purpose");
      expect(purposes).toHaveLength(5);
      for (const node of purposes) {
        for (const grant of NEW_GRANTS) expect(node.textContent).not.toBe(grant.value);
      }
      expect(purposes.map((node) => node.textContent)).toContain(
        "Sign a user out of every session — used to revoke sign-in sessions when an account is compromised or offboarded.",
      );
      expect(purposes.some((node) => /group/i.test(node.textContent ?? ""))).toBe(true);
      // The pre-W05 roles are not new, so they get no purpose row.
      expect(purposes.some((node) => /Set a user's password/.test(node.textContent ?? ""))).toBe(false);
    });

    it("shows the notice when only the version numbers differ", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({
        connection: staleConnection({ grantHealth: "active", lastErrorCode: null, missingGrants: [] }),
      })));

      render(<M365CustomerGraphActionsCard />);

      expect(await screen.findByTestId("m365-actions-upgrade-notice")).toBeInTheDocument();
    });

    it("omits the notice when the manifest is current", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: connection() })));

      render(<M365CustomerGraphActionsCard />);

      expect(await screen.findByText("Northwind Tenant")).toBeInTheDocument();
      expect(screen.queryByTestId("m365-actions-upgrade-notice")).not.toBeInTheDocument();
    });

    it("does not present the five expected-new roles as an error while manifest-stale", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: staleConnection() })));

      render(<M365CustomerGraphActionsCard />);

      await screen.findByTestId("m365-actions-upgrade-notice");
      expect(screen.queryByRole("heading", { name: "Missing permissions" })).not.toBeInTheDocument();
      expect(screen.queryByTestId("m365-actions-revoked-grant")).not.toBeInTheDocument();
    });

    it("falls back to the unknown purpose for a role without a purpose key", async () => {
      const unknownGrant = {
        resourceApplicationId: GRAPH_APP_ID,
        appRoleId: "88888888-8888-4888-8888-888888888888",
        value: "Totally.New.Role",
      };
      const { M365_PERMISSION_PROFILES } = await import("@breeze/shared");
      const profile = M365_PERMISSION_PROFILES["customer-graph-actions"];
      const original = profile.applicationPermissionAssignments;
      (profile as { applicationPermissionAssignments?: unknown }).applicationPermissionAssignments = [
        ...(original ?? []),
        unknownGrant,
      ];
      try {
        fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({
          profile: { ...envelope().profile, requiredGrants: [...REQUIRED_GRANTS, unknownGrant] },
          connection: staleConnection(),
        })));

        render(<M365CustomerGraphActionsCard />);

        await screen.findByTestId("m365-actions-upgrade-notice");
        const purposes = screen.getAllByTestId("m365-actions-v2-purpose");
        expect(purposes).toHaveLength(6);
        expect(purposes.map((node) => node.textContent)).toContain("Used by a Microsoft 365 action in Breeze.");
        expect(purposes.every((node) => (node.textContent ?? "").trim().length > 0)).toBe(true);
      } finally {
        (profile as { applicationPermissionAssignments?: unknown }).applicationPermissionAssignments = original;
      }
    });

    it("starts the existing upgrade-consent route through runAction and navigates to Microsoft", async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse(envelope({ connection: staleConnection() })))
        .mockResolvedValueOnce(makeResponse({
          adminConsentUrl: "https://login.microsoftonline.com/common/adminconsent?state=raw",
        }));

      render(<M365CustomerGraphActionsCard />);
      fireEvent.click(await screen.findByRole("button", { name: "Review and approve new permissions" }));

      await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
      expect(fetchWithAuthMock).toHaveBeenLastCalledWith(
        `/m365/customer-graph-actions/connections/${CONNECTION_ID}/upgrade-consent?orgId=${ORG_A}`,
        { method: "POST" },
      );
      await waitFor(() => expect(navigateToMicrosoftLoginMock).toHaveBeenCalledWith(
        "https://login.microsoftonline.com/common/adminconsent?state=raw",
      ));
    });

    it("refuses a non-Microsoft upgrade consent URL", async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse(envelope({ connection: staleConnection() })))
        .mockResolvedValueOnce(makeResponse({ adminConsentUrl: "https://evil.example/adminconsent" }));

      render(<M365CustomerGraphActionsCard />);
      fireEvent.click(await screen.findByRole("button", { name: "Review and approve new permissions" }));

      await waitFor(() => expect(runActionMock).toHaveBeenCalledTimes(1));
      expect(navigateToMicrosoftLoginMock).not.toHaveBeenCalled();
    });

    it("disables the upgrade button without organizations:write", async () => {
      state.canWrite = false;
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: staleConnection() })));

      render(<M365CustomerGraphActionsCard />);

      expect(await screen.findByRole("button", { name: "Review and approve new permissions" })).toBeDisabled();
    });

    it("keeps the full Re-consent button on its existing behaviour", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: staleConnection() })));

      render(<M365CustomerGraphActionsCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Re-consent" }));
      expect(await screen.findByTestId("m365-actions-preflight")).toBeInTheDocument();
    });

    it("still shows the unexpected-grant alert on a kept-stale row (lastErrorCode manifest_stale)", async () => {
      const unexpected = {
        resourceApplicationId: GRAPH_APP_ID,
        appRoleId: "66666666-6666-4666-8666-666666666666",
        value: "Directory.ReadWrite.All",
      };
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({
        connection: staleConnection({
          observedGrants: PRE_W05_GRANTS.concat(unexpected),
          unexpectedGrants: [unexpected],
        }),
      })));

      render(<M365CustomerGraphActionsCard />);

      const alert = await screen.findByRole("alert", { name: "Unexpected permissions detected" });
      expect(alert).toHaveTextContent("Directory.ReadWrite.All");
    });

    it("warns when a pre-existing role is no longer observed on a verified stale row", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({
        connection: staleConnection({
          observedGrants: [PRE_W05_GRANTS[0]],
          missingGrants: [PRE_W05_GRANTS[1], ...NEW_GRANTS],
        }),
      })));

      render(<M365CustomerGraphActionsCard />);

      const warning = await screen.findByTestId("m365-actions-revoked-grant");
      expect(warning).toHaveTextContent(
        "Microsoft 365 no longer shows a permission this connection already had: User-PasswordProfile.ReadWrite.All.",
      );
      expect(warning).not.toHaveTextContent("User.ReadWrite.All.");
    });

    it("does not warn about a pre-existing role when permissions were never verified", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({
        connection: staleConnection({ observedGrants: [], grantsVerifiedAt: null }),
      })));

      render(<M365CustomerGraphActionsCard />);

      await screen.findByTestId("m365-actions-upgrade-notice");
      expect(screen.queryByTestId("m365-actions-revoked-grant")).not.toBeInTheDocument();
    });
  });
});

describe("M365CustomerGraphActionsCard — the name of the consent button", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.currentOrgId = ORG_A;
    state.jwtScope = "partner";
    state.jwtOrgId = null;
    state.canWrite = true;
  });
  // What the server answers while no tenant was bound: a row is there from the first attempt on.
  const unbound = {
    tenantId: null, displayName: null, status: "pending-consent", observedGrants: [], missingGrants: [],
    grantHealth: "degraded", grantsVerifiedAt: null, lastVerifiedAt: null,
  };

  it.each([
    ["was cancelled", { ...unbound, lastErrorCode: "consent_cancelled" }, "Grant admin actions…"],
    ["was never finished", unbound, "Grant admin actions…"],
    ["is stored, also when renewing it was cancelled", { status: "pending-consent", lastErrorCode: "consent_cancelled" }, "Re-consent"],
  ])("a consent that %s", async (_what, row, name) => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(envelope({ connection: connection(row) })));
    render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByRole("button", { name })).toBeEnabled();
    expect(screen.queryByRole("button", { name: name === "Re-consent" ? "Grant admin actions…" : "Re-consent" })).toBeNull();
  });
});

describe("M365CustomerGraphActionsCard — executor_unavailable copy (#9323)", () => {
  const PENDING_COPY = "Couldn't finish connecting. Try Connect again; if it keeps failing, contact support.";
  const RETEST_COPY = "The verification service is unavailable. Retest later.";

  beforeEach(() => {
    vi.clearAllMocks();
    state.currentOrgId = ORG_A;
    state.jwtScope = "partner";
    state.jwtOrgId = null;
    state.canWrite = true;
    state.successMessages = [];
    state.errorMessages = [];
  });

  it("shows the sentence exactly once when the callback and the connection carry the same code", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "degraded", lastErrorCode: "executor_unavailable" }) })),
    );
    render(<M365CustomerGraphActionsCard callbackResult="executor_unavailable" />);
    await screen.findByRole("button", { name: "Re-consent" });
    expect(screen.getAllByText(RETEST_COPY)).toHaveLength(1);
  });

  it("still shows the connection error when the callback result is a different code", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "degraded", lastErrorCode: "executor_unavailable" }) })),
    );
    render(<M365CustomerGraphActionsCard callbackResult="consent_expired" />);
    expect(await screen.findByText(RETEST_COPY)).toBeInTheDocument();
    expect(screen.getByText("The consent session expired. Start consent again.")).toBeInTheDocument();
  });

  it("pending-consent: no Retest wording, one sentence, Re-consent present", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "pending-consent", lastErrorCode: "executor_unavailable" }) })),
    );
    render(<M365CustomerGraphActionsCard callbackResult="executor_unavailable" />);
    expect(await screen.findByRole("button", { name: "Re-consent" })).toBeInTheDocument();
    expect(screen.getAllByText(PENDING_COPY)).toHaveLength(1);
    expect(document.body).not.toHaveTextContent(/retest/i);
  });

  it("pending-consent without a callback: connection box uses the no-Retest copy", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "pending-consent", lastErrorCode: "executor_unavailable" }) })),
    );
    render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByText(PENDING_COPY)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/retest/i);
  });

  it("degraded keeps the Retest wording", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "degraded", lastErrorCode: "executor_unavailable" }) })),
    );
    render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByText(RETEST_COPY)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retest" })).toBeInTheDocument();
  });
});

describe("M365CustomerGraphActionsCard — executor_unavailable edge cases (#9323)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.currentOrgId = ORG_A;
    state.jwtScope = "partner";
    state.jwtOrgId = null;
    state.canWrite = true;
    state.successMessages = [];
    state.errorMessages = [];
  });

  it("keeps both messages when the callback code differs from the connection code", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status: "degraded", lastErrorCode: "admin_role_required" }) })),
    );
    render(<M365CustomerGraphActionsCard callbackResult="executor_unavailable" />);
    expect(await screen.findByText("A Global Administrator or Privileged Role Administrator must grant consent.")).toBeInTheDocument();
    expect(screen.getByText("The verification service is unavailable. Retest later.")).toBeInTheDocument();
  });

  it.each(["verifying", "suspended", "revoked"])("%s has no Retest button, so it gets the no-Retest copy", async (status) => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(envelope({ connection: connection({ status, lastErrorCode: "executor_unavailable" }) })),
    );
    render(<M365CustomerGraphActionsCard />);
    expect(await screen.findByText("Couldn't finish connecting. Try Connect again; if it keeps failing, contact support.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retest" })).not.toBeInTheDocument();
  });
});
