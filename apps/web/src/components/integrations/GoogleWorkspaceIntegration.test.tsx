import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n, loadLocale } from "@/lib/i18n";
import GoogleWorkspaceIntegration from "./GoogleWorkspaceIntegration";
import { GOOGLE_DWD_SCOPES_CSV } from "@breeze/shared";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";

vi.mock("../../stores/auth", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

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

const CONNECTED = {
  connected: true, customerDomain: "acme.test", adminEmail: "admin@acme.test",
  serviceAccountEmail: "sa@acme.test", status: "active", lastVerifiedAt: null,
};
const posts = () => fetchWithAuthMock.mock.calls.filter(([, init]) => init?.method === "POST");

describe("GoogleWorkspaceIntegration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStore.setState({ currentOrgId: "org-1", allOrgs: false });
  });

  it("says that a connection whose last check failed needs attention, with the reason", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({
        ...CONNECTED,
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
    fetchWithAuthMock.mockResolvedValue(makeResponse({ ...CONNECTED, lastProbeStatus }));
    render(<GoogleWorkspaceIntegration />);
    expect(await screen.findByText("Active")).toBeInTheDocument();
    expect(screen.queryByTestId("google-workspace-needs-attention")).toBeNull();
  });

  it("asks for an organization, and reads nothing, while all organizations are open", () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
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

  it("keeps the red error UI for a genuine (non-404) load failure", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({ error: "Boom" }, false, 500),
    );

    render(<GoogleWorkspaceIntegration />);

    await waitFor(() =>
      expect(
        screen.getByText(/Failed to load connection \(500\): Boom/i),
      ).toBeInTheDocument(),
    );
    // Not swallowed into the calm state.
    expect(
      screen.queryByTestId("google-workspace-not-enabled"),
    ).not.toBeInTheDocument();
    // A connection may be stored behind the failure: no form, only Retry.
    expect(screen.queryByRole("button", { name: /Save & verify/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Not connected")).toBeNull();
    expect(screen.queryByPlaceholderText("example.com")).toBeNull();
    fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
    fireEvent.click(screen.getByTestId("google-workspace-load-error-retry"));
    expect(await screen.findByDisplayValue("acme.test")).toBeInTheDocument();
    expect(screen.queryByTestId("google-workspace-load-error")).toBeNull();
  });

  it("a save without a key leaves the key out of the request", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
    render(<GoogleWorkspaceIntegration />);
    fireEvent.click(await screen.findByRole("button", { name: /Update connection/i }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1]!.body as string)).toEqual({
      customerDomain: "acme.test", adminEmail: "admin@acme.test",
    });
  });

  it.each([
    ["admin email", "admin@acme.test", "it@acme.test"],
    ["domain", "acme.test", "other.test"],
  ])("asks for the key again as soon as the %s is edited", async (_name, stored, next) => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
    render(<GoogleWorkspaceIntegration />);
    const field = await screen.findByDisplayValue(stored);
    const save = screen.getByRole("button", { name: /Update connection/i });
    expect(screen.getByText(/leave blank to keep the stored key/i)).toBeInTheDocument();
    expect(save).toBeEnabled();

    fireEvent.change(field, { target: { value: next } });
    expect(screen.queryByText(/leave blank to keep the stored key/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("google-key-required")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/stored, encrypted/i)).not.toBeInTheDocument();
    expect(save).toBeDisabled();

    fireEvent.change(field, { target: { value: stored } });
    expect(screen.getByText(/leave blank to keep the stored key/i)).toBeInTheDocument();
    expect(save).toBeEnabled();
  });

  it("Disconnect asks first and names what is deleted", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
    const deletes = () => fetchWithAuthMock.mock.calls.filter(([, init]) => init?.method === "DELETE");
    render(<GoogleWorkspaceIntegration />);
    fireEvent.click(await screen.findByRole("button", { name: /Disconnect/i }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("acme.test");
    expect(dialog).toHaveTextContent(/service-account key/i);
    expect(deletes()).toHaveLength(0);
    fireEvent.click(screen.getByTestId("google-workspace-disconnect-confirm"));
    await waitFor(() => expect(deletes()).toHaveLength(1));
  });

  it("keeps the red error UI for a network error", async () => {
    fetchWithAuthMock.mockRejectedValue(new Error("Network down"));

    render(<GoogleWorkspaceIntegration />);

    await waitFor(() =>
      expect(
        screen.getByText(/Failed to load connection: Network down/i),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByTestId("google-workspace-not-enabled"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("google-workspace-load-error-retry")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save & verify/i })).toBeNull();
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

  it("says Not connected for a connection that was never made and for one that was removed", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
    const { unmount } = render(<GoogleWorkspaceIntegration />);
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.queryByText("Inactive")).toBeNull();
    unmount();

    fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
    render(<GoogleWorkspaceIntegration />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    expect(screen.queryByText("Not connected")).toBeNull();
    fireEvent.click(screen.getByTestId("google-workspace-disconnect-confirm"));
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.queryByText("Inactive")).toBeNull();
  });

  it("acts on the organization it was read for, and drops it as soon as another one is chosen", async () => {
    useOrgStore.setState({ currentOrgId: "org-a" });
    fetchWithAuthMock.mockImplementation(async (_url, init) =>
      (init as { orgIdOverride?: string } | undefined)?.orgIdOverride === "org-a"
        ? makeResponse(CONNECTED)
        : new Promise<Response>(() => {}));
    render(<GoogleWorkspaceIntegration />);
    await screen.findByDisplayValue("acme.test");
    act(() => useOrgStore.setState({ currentOrgId: "org-b" }));
    expect(screen.queryByDisplayValue("acme.test")).toBeNull();
    expect(fetchWithAuthMock.mock.calls.at(-1)![1]).toMatchObject({ orgIdOverride: "org-b" });
    act(() => useOrgStore.setState({ currentOrgId: null }));
  });
});

describe("GoogleWorkspaceIntegration: the key field", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStore.setState({ currentOrgId: "org-1", allOrgs: false });
  });

  it("blurs a key, and not the hint of the empty field", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
    render(<GoogleWorkspaceIntegration />);
    const field = await screen.findByPlaceholderText("Paste the full service-account JSON key file here");
    expect(field).not.toHaveClass("blur-[3px]");
    fireEvent.change(field, { target: { value: "{}" } });
    expect(field).toHaveClass("blur-[3px]");
    fireEvent.click(screen.getByRole("button", { name: "Show key" }));
    expect(field).not.toHaveClass("blur-[3px]");
  });
});

describe("GoogleWorkspaceIntegration in another language", () => {
  beforeEach(async () => {
    await loadLocale("de-DE");
    await i18n.changeLanguage("de-DE");
  });
  afterEach(async () => { await i18n.changeLanguage("en"); });

  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStore.setState({ currentOrgId: "org-1", allOrgs: false });
  });

  it("says what to paste and that saving asks for MFA", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
    render(<GoogleWorkspaceIntegration />);
    expect(await screen.findByPlaceholderText("Fügen Sie hier die vollständige JSON-Schlüsseldatei des Dienstkontos ein")).toBeInTheDocument();
    expect(screen.getByText(/Zum Speichern ist eine MFA-Bestätigung erforderlich\.$/)).toBeInTheDocument();
  });

  it.each([
    ["de-DE", "E-Mail des Superadministrators (in dessen Namen gehandelt wird)"],
    ["fr-FR", "Email super-admin (au nom duquel Breeze agit)"],
    ["fr-CA", "Courriel super-admin (au nom duquel Breeze agit)"],
  ])("%s asks for the super-admin Breeze acts for, not for a forged address", async (locale, label) => {
    await loadLocale(locale as "de-DE");
    await i18n.changeLanguage(locale);
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
    render(<GoogleWorkspaceIntegration />);
    expect(await screen.findByText(label)).toBeInTheDocument();
  });

  it("says that a key is stored", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
    render(<GoogleWorkspaceIntegration />);
    expect(await screen.findByPlaceholderText("•••••••••• (gespeichert, verschlüsselt)")).toBeInTheDocument();
  });
});
