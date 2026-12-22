import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import GoogleWorkspaceIntegration from "./GoogleWorkspaceIntegration";
import { GOOGLE_DWD_SCOPES_CSV } from "@breeze/shared";
import { fetchWithAuth } from "../../stores/auth";

vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

type Scope = {
  status: string;
  scope: "org" | "all" | null;
  orgId: string | null;
};
const orgScope = vi.hoisted(() => ({
  current: { status: "resolved", scope: "org", orgId: "org-1" } as Scope,
}));
vi.mock("@/hooks/useOrgScope", () => ({ useOrgScope: () => orgScope.current }));
vi.mock("../../hooks/useOrgScope", () => ({ useOrgScope: () => orgScope.current }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeResponse(
  payload: unknown,
  ok = true,
  status = ok ? 200 : 500,
): Response {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Error",
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

describe("GoogleWorkspaceIntegration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orgScope.current = { status: "resolved", scope: "org", orgId: "org-1" };
  });

  const connected = {
    connected: true,
    customerDomain: "example.com",
    adminEmail: "admin@example.com",
    serviceAccountEmail: "sa@proj.iam.gserviceaccount.com",
    lastVerifiedAt: "2026-11-01T10:00:00.000Z",
  };

  it("says that a connection whose last check failed needs attention, with the reason", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({
        ...connected,
        lastProbeStatus: "failed",
        lastProbeError: "Delegation was removed",
        lastProbeAt: "2026-11-02T10:00:00.000Z",
      }),
    );
    render(<GoogleWorkspaceIntegration />);
    expect(await screen.findByTestId("google-workspace-needs-attention")).toBeInTheDocument();
    expect(screen.getByTestId("google-workspace-probe-failed")).toHaveTextContent("Delegation was removed");
    expect(screen.queryByText("Active")).toBeNull();
  });

  it.each(["ok", "unavailable", null])("shows Active when the last check says %s", async (lastProbeStatus) => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ ...connected, lastProbeStatus }));
    render(<GoogleWorkspaceIntegration />);
    expect(await screen.findByText("Active")).toBeInTheDocument();
    expect(screen.queryByTestId("google-workspace-needs-attention")).toBeNull();
  });

  it("asks for an organization, and reads nothing, while all organizations are open", () => {
    orgScope.current = { status: "resolved", scope: "all", orgId: null };
    render(<GoogleWorkspaceIntegration />);
    expect(screen.getByText(/belongs to one organization/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save & verify/i })).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("renders a calm not-enabled state (no red error, no connect form) when the feature flag is off (404 not enabled)", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(
        { error: "Google Workspace integration is not enabled" },
        false,
        404,
      ),
    );

    render(<GoogleWorkspaceIntegration />);

    // Calm not-enabled empty state is shown.
    await waitFor(() =>
      expect(
        screen.getByTestId("google-workspace-not-enabled"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText(
        /Google Workspace integration is not enabled on this instance/i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/GOOGLE_WORKSPACE_ENABLED/)).toBeInTheDocument();

    // The red "Failed to load connection" error is NOT rendered.
    expect(
      screen.queryByText(/Failed to load connection/i),
    ).not.toBeInTheDocument();

    // The connect form (service-account JSON paste) is hidden.
    expect(
      screen.queryByText(/Service-account JSON key/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Save & verify/i }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["an error of the server", () => Promise.resolve(makeResponse({ error: "Boom" }, false, 500))],
    ["no answer", () => Promise.reject(new Error("Network down"))],
  ])("shows only the error with Retry after a failed read: %s", async (_name, failure) => {
    fetchWithAuthMock.mockImplementationOnce(failure);
    render(<GoogleWorkspaceIntegration />);

    expect(await screen.findByTestId("google-workspace-load-error")).toHaveTextContent("The connection could not be loaded");
    expect(screen.queryByTestId("google-workspace-not-enabled")).toBeNull();
    // Neither a state nor a form: whether a connection exists is not known.
    expect(screen.queryByText("Inactive")).toBeNull();
    expect(screen.queryByRole("button", { name: /Save & verify/i })).toBeNull();
    expect(screen.queryByPlaceholderText("example.com")).toBeNull();

    fetchWithAuthMock.mockResolvedValue(makeResponse(connected));
    fireEvent.click(screen.getByTestId("google-workspace-load-error-retry"));
    expect(await screen.findByDisplayValue("example.com")).toBeInTheDocument();
    expect(screen.queryByTestId("google-workspace-load-error")).toBeNull();
  });

  it("lists every DWD scope the API requests, including the Gmail inbound connector scopes", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));

    render(<GoogleWorkspaceIntegration />);

    // The setup instructions render the one shared list, so the scopes an admin
    // pastes into Google Admin cannot drift from what the API requests.
    const scopes = await screen.findByText(
      (_, el) => el?.tagName === "PRE" && el.textContent === GOOGLE_DWD_SCOPES_CSV,
    );
    const rendered = scopes.textContent ?? "";
    expect(rendered).toContain("https://www.googleapis.com/auth/gmail.readonly");
    expect(rendered.split(",")).toContain("openid");
    expect(rendered).toContain("https://www.googleapis.com/auth/userinfo.email");
    expect(rendered).not.toContain("gmail.modify");
  });
});
