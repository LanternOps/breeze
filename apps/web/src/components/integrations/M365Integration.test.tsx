import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "i18next";
import M365Integration from "./M365Integration";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";
import { useOrgStore } from "../../stores/orgStore";

vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(vi.fn(), {
    getState: () => ({ tokens: null }),
  }),
}));

vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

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

describe("M365Integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders a calm not-enabled state (no red error, no connect form) when the feature flag is off (404 not enabled)", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse(
        { error: "Microsoft 365 integration is not enabled" },
        false,
        404,
      ),
    );

    render(<M365Integration />);

    await waitFor(() =>
      expect(screen.getByTestId("m365-not-enabled")).toBeInTheDocument(),
    );
    expect(
      screen.getByText(
        /Legacy direct connection is not enabled on this instance/i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/M365_ENABLED/)).toBeInTheDocument();

    // The red "Failed to load connection" error is NOT rendered.
    expect(
      screen.queryByText(/Failed to load connection/i),
    ).not.toBeInTheDocument();

    // The connect form (client secret) is hidden.
    expect(screen.queryByText(/Client secret/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Save & verify/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps the red error UI for a genuine (non-404) load failure", async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeResponse({ error: "Boom" }, false, 500),
    );

    render(<M365Integration />);

    await waitFor(() =>
      expect(
        screen.getByText(/Failed to load connection \(500\): Boom/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("m365-not-enabled")).not.toBeInTheDocument();
    // A connection may be stored behind the failure: no form, only Retry.
    expect(screen.queryByRole("button", { name: /Save & verify/i })).not.toBeInTheDocument();
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
    fireEvent.click(screen.getByTestId("m365-load-error-retry"));
    expect(await screen.findByRole("button", { name: /Save & verify/i })).toBeInTheDocument();
  });

  it("keeps the red error UI for a network error", async () => {
    fetchWithAuthMock.mockRejectedValue(new Error("Network down"));

    render(<M365Integration />);

    await waitFor(() =>
      expect(
        screen.getByText(/Failed to load connection: Network down/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("m365-not-enabled")).not.toBeInTheDocument();
  });
  describe("connected legacy card", () => {
    const CONNECTED = {
      connected: true,
      tenantId: "44444444-4444-4444-8444-444444444444",
      clientId: "55555555-5555-4555-8555-555555555555",
      displayName: "Northwind Traders",
      status: "active",
      lastVerifiedAt: "2026-07-10T10:00:00.000Z",
    };

    it("never renders an h1 — the page owns the only one", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
      render(<M365Integration />);
      expect(
        await screen.findByRole("heading", { level: 2, name: /legacy app registration/i }),
      ).toBeInTheDocument();
      expect(screen.queryAllByRole("heading", { level: 1 })).toHaveLength(0);
      expect(screen.getByRole("heading", { level: 3, name: "Connection" })).toBeInTheDocument();
    });

    it("never renders an h1 in the not-enabled state either", async () => {
      fetchWithAuthMock.mockResolvedValue(
        makeResponse({ error: "Microsoft 365 integration is not enabled" }, false, 404),
      );
      render(<M365Integration />);
      await screen.findByTestId("m365-not-enabled");
      expect(screen.queryAllByRole("heading", { level: 1 })).toHaveLength(0);
      expect(screen.getByRole("heading", { level: 2, name: /^Microsoft 365/ })).toBeInTheDocument();
      expect(screen.getByTestId("maturity-badge-m365")).toBeInTheDocument();
    });

    it("a save without a secret leaves the secret out of the request", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
      render(<M365Integration />);
      fireEvent.click(await screen.findByRole("button", { name: /Update connection/i }));
      await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([, i]) => i?.method === "POST")).toBe(true));
      const [, init] = fetchWithAuthMock.mock.calls.find(([, i]) => i?.method === "POST")!;
      expect(JSON.parse(init!.body as string)).toEqual({
        tenantId: CONNECTED.tenantId, clientId: CONNECTED.clientId,
      });
    });

    it("another organization in the store: the earlier connection leaves the screen at once and its own is read", async () => {
      const OTHER = { ...CONNECTED, clientId: "66666666-6666-4666-8666-666666666666", displayName: "Fabrikam" };
      useOrgStore.setState({ currentOrgId: "org-a" });
      fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
      try {
        render(<M365Integration />);
        expect(await screen.findByDisplayValue(CONNECTED.clientId)).toBeInTheDocument();
        let answer!: (r: Response) => void;
        fetchWithAuthMock.mockReturnValue(new Promise<Response>((r) => { answer = r; }));
        act(() => useOrgStore.setState({ currentOrgId: "org-b" }));
        expect(screen.queryByDisplayValue(CONNECTED.clientId)).toBeNull();
        expect(screen.queryByRole("button", { name: /Update connection|Disconnect/i })).toBeNull();
        await act(async () => answer(makeResponse(OTHER)));
        expect(await screen.findByDisplayValue(OTHER.clientId)).toBeInTheDocument();
      } finally {
        useOrgStore.setState({ currentOrgId: null });
      }
    });

    it("asks for confirmation before disconnecting and does nothing when declined", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
      render(<M365Integration />);
      fireEvent.click(await screen.findByRole("button", { name: /Disconnect/i }));
      const question = await screen.findByTestId("m365-legacy-disconnect-dialog");
      expect(question).toHaveTextContent("Disconnect the legacy direct connection?");
      expect(question).toHaveTextContent(/Breeze deletes the stored app registration credentials/);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByTestId("m365-legacy-disconnect-dialog")).toBeNull();
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      expect(fetchWithAuthMock).not.toHaveBeenCalledWith("/m365/connection", { method: "DELETE" });
    });

    it("disconnects once confirmed", async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse(CONNECTED))
        .mockResolvedValueOnce(makeResponse({ connected: false }));
      render(<M365Integration />);
      fireEvent.click(await screen.findByRole("button", { name: /Disconnect/i }));
      fireEvent.click(await screen.findByTestId("m365-legacy-disconnect-confirm"));
      await waitFor(() =>
        expect(fetchWithAuthMock).toHaveBeenCalledWith("/m365/connection", { method: "DELETE" }),
      );
      expect(await screen.findByRole("button", { name: /Save & verify/i })).toBeInTheDocument();
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "success", message: "Legacy direct connection disconnected" }));
    });

    it("keeps the connection and says why when the server refuses to disconnect", async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse(CONNECTED))
        .mockResolvedValueOnce(makeResponse({ error: "Not allowed here" }, false, 403));
      render(<M365Integration />);
      fireEvent.click(await screen.findByRole("button", { name: /Disconnect/i }));
      fireEvent.click(await screen.findByTestId("m365-legacy-disconnect-confirm"));
      expect(await screen.findByText("Not allowed here")).toBeInTheDocument();
      expect(screen.getByDisplayValue(CONNECTED.clientId)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Disconnect/i })).toBeEnabled();
    });

    it("shows the Legacy badge and precedence note only when asked to", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
      const view = render(<M365Integration />);
      await screen.findByRole("heading", { level: 2, name: /Microsoft 365/ });
      expect(screen.queryByTestId("m365-legacy-badge")).not.toBeInTheDocument();
      expect(screen.queryByTestId("m365-legacy-precedence-note")).not.toBeInTheDocument();

      view.rerender(<M365Integration legacyBadge showPrecedenceNote />);
      expect(screen.getByTestId("m365-legacy-badge")).toHaveTextContent("Legacy");
      expect(screen.getByTestId("m365-legacy-precedence-note")).toBeInTheDocument();
    });

    it("reports its connection status to the container", async () => {
      const onStatusChange = vi.fn();
      fetchWithAuthMock.mockResolvedValue(makeResponse(CONNECTED));
      render(<M365Integration onStatusChange={onStatusChange} />);
      await waitFor(() => expect(onStatusChange).toHaveBeenLastCalledWith("connected"));
      expect(onStatusChange).toHaveBeenCalledWith("loading");
    });
  });

  describe("legacy card scope copy (#9320)", () => {
    beforeEach(() => {
      useOrgStore.setState({
        currentOrgId: "org-1",
        organizations: [{ id: "org-1", name: "Northwind Traders" }],
      } as never);
    });

    it("names the organization and the legacy scope in the heading", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration />);
      const h = await screen.findByRole("heading", { level: 2 });
      expect(h).toHaveTextContent(/legacy app registration/i);
      expect(h).toHaveTextContent(/Breeze AI only/i);
      expect(h).toHaveTextContent("Northwind Traders");
    });

    it("lists what it does not power", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration />);
      const list = await screen.findByTestId("m365-legacy-does-not-power");
      expect(list).toHaveTextContent(/tenant sync/i);
      expect(list).toHaveTextContent("m365_query_*");
      expect(screen.getByTestId("m365-legacy-powers")).toHaveTextContent(/reset password/i);
      expect(screen.queryByTestId("m365-legacy-use-consent")).not.toBeInTheDocument();
    });

    it("points to Connect with Microsoft when consent is available", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration consentAvailable />);
      expect(await screen.findByTestId("m365-legacy-use-consent")).toBeInTheDocument();
    });

    it("uses a GUID placeholder, not the onmicrosoft domain", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration />);
      const input = await screen.findByLabelText(/Tenant ID/i);
      expect(input.getAttribute("placeholder")).not.toMatch(/onmicrosoft/i);
      expect(input.getAttribute("placeholder")).toMatch(/00000000-0000-0000-0000-000000000000/);
    });

    it("rejects a domain-form tenant id client-side: Save disabled, hint shown, no request", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration />);
      fireEvent.change(await screen.findByLabelText(/Tenant ID/i), {
        target: { value: "contoso.onmicrosoft.com" },
      });
      fireEvent.change(screen.getByLabelText(/App \(client\) ID/i), {
        target: { value: "55555555-5555-4555-8555-555555555555" },
      });
      fireEvent.change(screen.getByLabelText(/^Client secret/i), { target: { value: "s3cret" } });
      const save = screen.getByRole("button", { name: /Save & verify/i });
      expect(save).toBeDisabled();
      expect(screen.getByTestId("m365-tenant-id-hint")).toHaveTextContent(/Directory \(tenant\) ID/);
      fireEvent.click(save);
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1); // only the initial GET
    });

    it("enables Save for a valid tenant GUID with no hint", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration />);
      fireEvent.change(await screen.findByLabelText(/Tenant ID/i), {
        target: { value: "44444444-4444-4444-8444-444444444444" },
      });
      fireEvent.change(screen.getByLabelText(/App \(client\) ID/i), {
        target: { value: "55555555-5555-4555-8555-555555555555" },
      });
      fireEvent.change(screen.getByLabelText(/^Client secret/i), { target: { value: "s3cret" } });
      expect(screen.getByRole("button", { name: /Save & verify/i })).toBeEnabled();
      expect(screen.queryByTestId("m365-tenant-id-hint")).not.toBeInTheDocument();
    });

    it("tells the admin to search All applications for an existing Breeze app", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration />);
      await screen.findByLabelText(/Tenant ID/i);
      expect(document.body.textContent).toMatch(/All applications/);
    });
  });

  describe("the stored secret belongs to its tenant and app", () => {
    const TENANT = "44444444-4444-4444-8444-444444444444";
    const CLIENT = "55555555-5555-4555-8555-555555555555";

    it.each([
      ["tenant id", TENANT, "66666666-6666-4666-8666-666666666666"],
      ["client id", CLIENT, "77777777-7777-4777-8777-777777777777"],
    ])("asks for the secret again as soon as the %s is edited", async (_name, stored, next) => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({
        connected: true, tenantId: TENANT, clientId: CLIENT, displayName: "Northwind Traders", status: "active", lastVerifiedAt: null,
      }));
      render(<M365Integration />);
      const field = await screen.findByDisplayValue(stored);
      const save = screen.getByRole("button", { name: /Update connection/i });
      expect(screen.getByText(/leave blank to keep the stored secret/i)).toBeInTheDocument();
      expect(save).toBeEnabled();

      fireEvent.change(field, { target: { value: next } });
      expect(screen.queryByText(/leave blank to keep the stored secret/i)).not.toBeInTheDocument();
      expect(screen.getByTestId("m365-secret-required")).toBeInTheDocument();
      expect(screen.queryByPlaceholderText(/stored, encrypted/i)).not.toBeInTheDocument();
      expect(save).toBeDisabled();

      fireEvent.change(field, { target: { value: stored } });
      expect(screen.getByText(/leave blank to keep the stored secret/i)).toBeInTheDocument();
      expect(save).toBeEnabled();
    });
  });

  it("says Not connected for a connection that was never made and for one that was removed", async () => {
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
    const { unmount } = render(<M365Integration />);
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.queryByText("Inactive")).toBeNull();
    unmount();

    fetchWithAuthMock.mockResolvedValue(makeResponse({
      connected: true, tenantId: "44444444-4444-4444-8444-444444444444", clientId: "55555555-5555-4555-8555-555555555555",
      displayName: "Northwind Traders", status: "active", lastVerifiedAt: null,
    }));
    render(<M365Integration />);
    fireEvent.click(await screen.findByRole("button", { name: /disconnect/i }));
    expect(screen.queryByText("Not connected")).toBeNull();
    fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
    const buttons = screen.getAllByRole("button", { name: /disconnect/i });
    fireEvent.click(buttons[buttons.length - 1]!);
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.queryByText("Inactive")).toBeNull();
  });

  describe("legacy card strings are localized", () => {
    const KEYS = {
      "m365Integration.savingRequiresMfa": "SENTINEL_MFA",
      "m365Integration.clientSecretPlaceholder": "SENTINEL_SECRET",
      "m365Integration.clientSecretStoredPlaceholder": "SENTINEL_STORED",
    };
    beforeEach(() => {
      for (const [k, v] of Object.entries(KEYS)) i18n.addResource("en", "integrations", k, v);
    });

    it("renders the MFA note and the not-connected secret placeholder from locale keys", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ connected: false }));
      render(<M365Integration />);
      expect(await screen.findByText(/SENTINEL_MFA/)).toBeInTheDocument();
      expect(screen.getByPlaceholderText("SENTINEL_SECRET")).toBeInTheDocument();
    });

    it("renders the stored-secret placeholder from a locale key when connected", async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({
        connected: true,
        tenantId: "44444444-4444-4444-8444-444444444444",
        clientId: "55555555-5555-4555-8555-555555555555",
        displayName: "Northwind Traders",
        status: "active",
        lastVerifiedAt: "2026-07-10T10:00:00.000Z",
      }));
      render(<M365Integration />);
      expect(await screen.findByPlaceholderText("SENTINEL_STORED")).toBeInTheDocument();
    });
  });
});
