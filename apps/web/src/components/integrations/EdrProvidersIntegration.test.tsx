import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let scope: "system" | "partner" | "organization" = "partner";
let canManagePartnerWide: boolean | undefined = true;
vi.mock("../../lib/authScope", () => ({
  getJwtClaims: () => ({ scope, orgId: null, partnerId: "partner-1" }),
  useJwtClaims: () => ({ status: "resolved", claims: { scope, orgId: null, partnerId: "partner-1" } }),
  loginPathWithNext: () => "/login",
}));
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: { canManagePartnerWide?: boolean } }) => unknown) =>
    selector({ user: { canManagePartnerWide } }),
}));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/permissions", () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: (selector: (s: { organizations: Array<{ id: string; name: string }> }) => unknown) =>
    selector({ organizations: [{ id: "org-1", name: "Acme" }] }),
}));

import EdrProvidersIntegration from "./EdrProvidersIntegration";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);
const res = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: "x", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const fakeProvider = {
  key: "fakevendor",
  label: "Fake Vendor",
  credentialFields: [
    { name: "apiKey", label: "API key", secret: true, required: true },
    { name: "accountId", label: "Account ID", secret: false, required: true },
  ],
  baseUrlPolicy: { required: true, pathPrefix: "/api/v1" },
  capabilities: { defaultIntervals: { detectionsMinutes: 5, inventoryMinutes: 60 } },
};

const conn = (o: Record<string, unknown> = {}) => ({
  id: "c1", partnerId: "p1", provider: "bitdefender", name: "Main GravityZone", baseUrl: null, region: null,
  vendorRootId: "r1", vendorRootName: "Root Co", vendorRootType: null, isActive: true, status: "connected",
  detectionIntervalMinutes: null, inventoryIntervalMinutes: 30,
  effectiveDetectionIntervalMinutes: 5, effectiveInventoryIntervalMinutes: 30,
  lastInventorySyncAt: "2026-09-15T11:50:00.000Z", lastInventorySyncStatus: "success", lastInventorySyncError: null,
  lastDetectionSyncAt: null, lastDetectionSyncStatus: null, lastDetectionSyncError: null,
  lastSyncTenants: 3, lastSyncUnmappedTenants: 1, lastSyncFailedTenants: 0, lastSyncEndpoints: 40,
  lastSyncLinkedEndpoints: 30, lastSyncAmbiguousEndpoints: 2, lastSyncOpenDetections: 7,
  capabilitiesSnapshot: null, createdAt: "", updatedAt: "", hasCredentials: true, hasWebhookSecret: false, ...o,
});

let connections: unknown[] = [conn()];
let overrides: (url: string, method: string) => Response | undefined = () => undefined;

function route() {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init as RequestInit | undefined)?.method ?? "GET";
    const o = overrides(url, method);
    if (o) return o;
    if (url === "/edr/connections" && method === "GET") return res({ data: connections });
    if (url === "/edr/providers") return res({ data: [fakeProvider] });
    if (url.endsWith("/tenants")) return res({ data: [], suggestions: [], summary: { tenants: 0, unmappedTenants: 0, unmappedEndpointCount: 0 } });
    if (url.startsWith("/edr/endpoints")) return res({ data: [] });
    return res({ success: true, data: {} });
  });
}
const calls = (method: string) =>
  fetchMock.mock.calls.filter(([, i]) => ((i as RequestInit | undefined)?.method ?? "GET") === method);

beforeEach(() => {
  vi.clearAllMocks();
  scope = "partner";
  canManagePartnerWide = true;
  connections = [conn()];
  overrides = () => undefined;
  route();
});
afterEach(() => vi.restoreAllMocks());

describe("EdrProvidersIntegration", () => {
  it("lists connections with the provider label and the per-stream cadence", async () => {
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-connection-c1")).toBeInTheDocument();
    expect(screen.getByTestId("edr-connection-c1").textContent).toContain("Bitdefender GravityZone");
    expect(screen.getByTestId("edr-connection-inventory-c1").textContent).toContain("30");
    expect(screen.getByTestId("edr-connection-detections-c1").textContent).toContain("5");
  });

  it("shows Inactive instead of Connected when the connection is switched off (11283)", async () => {
    connections = [conn({ isActive: false })];
    render(<EdrProvidersIntegration />);
    const badge = await screen.findByTestId("edr-connection-badge-inactive");
    expect(badge.textContent).toContain("Inactive");
    expect(screen.queryByTestId("edr-connection-badge-connected")).toBeNull();
  });

  it("keeps the Connected badge for an active connection (11283)", async () => {
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-connection-badge-connected")).toBeInTheDocument();
    expect(screen.queryByTestId("edr-connection-badge-inactive")).toBeNull();
  });

  it("shows the partner-only message and fetches nothing for an org-scoped user", async () => {
    scope = "organization";
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-providers-org-scope")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders the empty state when there are no connections", async () => {
    connections = [];
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-providers-empty")).toBeInTheDocument();
  });

  it("surfaces a load failure instead of the empty state", async () => {
    overrides = (url) => (url === "/edr/connections" ? res({ error: "x" }, false, 500) : undefined);
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-providers-error")).toBeInTheDocument();
    expect(screen.queryByTestId("edr-providers-empty")).toBeNull();
  });

  it("(a) builds the add form from the provider descriptor and POSTs the credentials blob", async () => {
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-providers-add"));
    await screen.findByTestId("edr-add-cred-apiKey");
    expect((screen.getByTestId("edr-add-cred-apiKey") as HTMLInputElement).type).toBe("password");
    expect((screen.getByTestId("edr-add-cred-accountId") as HTMLInputElement).type).toBe("text");
    expect(screen.getByTestId("edr-add-base-url")).toBeInTheDocument();
    expect(screen.getByTestId("edr-add-base-url-hint").textContent).toContain("/api/v1");

    fireEvent.change(screen.getByTestId("edr-add-name"), { target: { value: "Second" } });
    fireEvent.change(screen.getByTestId("edr-add-cred-apiKey"), { target: { value: "k" } });
    fireEvent.change(screen.getByTestId("edr-add-cred-accountId"), { target: { value: "acct" } });
    fireEvent.change(screen.getByTestId("edr-add-base-url"), { target: { value: "https://example.invalid" } });
    fireEvent.change(screen.getByTestId("edr-add-detection-interval"), { target: { value: "10" } });
    fireEvent.click(screen.getByTestId("edr-add-submit"));

    await waitFor(() => expect(calls("POST")).toHaveLength(1));
    const [url, init] = calls("POST")[0]!;
    expect(url).toBe("/edr/connections");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      provider: "fakevendor",
      name: "Second",
      baseUrl: "https://example.invalid",
      credentials: { apiKey: "k", accountId: "acct" },
      detectionIntervalMinutes: 10,
    });
  });

  it("(a) omits the Access URL input when the provider has no baseUrlPolicy", async () => {
    overrides = (url) =>
      url === "/edr/providers" ? res({ data: [{ ...fakeProvider, baseUrlPolicy: null }] }) : undefined;
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-providers-add"));
    await screen.findByTestId("edr-add-cred-apiKey");
    expect(screen.queryByTestId("edr-add-base-url")).toBeNull();
  });

  it("(a) keeps the form open when the vendor test fails the create (422)", async () => {
    overrides = (url, method) =>
      url === "/edr/connections" && method === "POST" ? res({ success: false, error: "Bad credentials" }, false, 422) : undefined;
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-providers-add"));
    await screen.findByTestId("edr-add-cred-apiKey");
    fireEvent.change(screen.getByTestId("edr-add-name"), { target: { value: "Second" } });
    fireEvent.change(screen.getByTestId("edr-add-cred-apiKey"), { target: { value: "k" } });
    fireEvent.change(screen.getByTestId("edr-add-cred-accountId"), { target: { value: "a" } });
    fireEvent.change(screen.getByTestId("edr-add-base-url"), { target: { value: "https://example.invalid" } });
    fireEvent.click(screen.getByTestId("edr-add-submit"));
    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("edr-add-name")).toBeInTheDocument();
  });

  it("(b) shows the reauth banner and opens credential editing from it", async () => {
    connections = [conn({ status: "reauth_required", provider: "fakevendor" })];
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-connection-reauth-banner")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("edr-connection-reauth"));
    expect(await screen.findByTestId("edr-connection-cred-apiKey")).toBeInTheDocument();
  });

  it("(c) hides every write control and shows one read-only notice without partner-wide access", async () => {
    canManagePartnerWide = false;
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-providers-readonly")).toBeInTheDocument();
    expect(screen.getByTestId("edr-connection-c1")).toBeInTheDocument();
    for (const id of [
      "edr-providers-add",
      "edr-connection-test",
      "edr-connection-sync",
      "edr-connection-save",
      "edr-connection-delete",
    ]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it("(e) a failed sync is toasted once by runAction and never twice", async () => {
    overrides = (url, method) =>
      url === "/edr/connections/c1/sync" && method === "POST" ? res({ error: "queue down" }, false, 500) : undefined;
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-sync"));
    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it("(g) delete is two-step: 409 CONFIRM_COUNTS -> confirm -> repeat with the counts", async () => {
    overrides = (url, method) => {
      if (method !== "DELETE") return undefined;
      if (url === "/edr/connections/c1") {
        return res({ error: "confirm", code: "CONFIRM_COUNTS", detections: 7, endpoints: 40, tenants: 3 }, false, 409);
      }
      return res({ success: true });
    };
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-delete"));
    const question = await screen.findByTestId("edr-connection-delete-dialog");
    for (const text of ["7 detections", "40 endpoints", "3 vendor tenants"]) expect(question).toHaveTextContent(text);
    expect(calls("DELETE")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("edr-connection-delete-confirm"));
    await waitFor(() => expect(calls("DELETE")).toHaveLength(2));
    expect(calls("DELETE")[1]![0]).toBe("/edr/connections/c1?confirm=7%3A40");
    // The first 409 is an expected step, not an error.
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("(g) declining the confirm sends no second DELETE", async () => {
    overrides = (url, method) =>
      method === "DELETE" ? res({ error: "confirm", code: "CONFIRM_COUNTS", detections: 1, endpoints: 2, tenants: 1 }, false, 409) : undefined;
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-delete"));
    await screen.findByTestId("edr-connection-delete-dialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("edr-connection-delete-dialog")).toBeNull();
    expect(calls("DELETE")).toHaveLength(1);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("(g) asks again with the new numbers when they changed while the question was open", async () => {
    let detections = 1;
    overrides = (url, method) =>
      method === "DELETE" ? res({ error: "confirm", code: "CONFIRM_COUNTS", detections: detections++, endpoints: 2, tenants: 1 }, false, 409) : undefined;
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-delete"));
    expect(await screen.findByTestId("edr-connection-delete-dialog")).toHaveTextContent("1 detections");
    fireEvent.click(screen.getByTestId("edr-connection-delete-confirm"));
    await waitFor(() => expect(screen.getByTestId("edr-connection-delete-dialog")).toHaveTextContent("2 detections"));
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("opens the test-result modal after Test", async () => {
    overrides = (url, method) =>
      url === "/edr/connections/c1/test" && method === "POST"
        ? res({ success: true, rootName: "Root Co", tenantCount: 3 })
        : undefined;
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-test"));
    expect(await screen.findByTestId("edr-test-modal")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("edr-test-modal")).toBeNull());
  });

  it("Save sends no credentials unless the user entered them", async () => {
    render(<EdrProvidersIntegration />);
    fireEvent.change(await screen.findByTestId("edr-connection-name"), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByTestId("edr-connection-save"));
    await waitFor(() => expect(calls("PATCH")).toHaveLength(1));
    const body = JSON.parse((calls("PATCH")[0]![1] as RequestInit).body as string);
    expect(body.name).toBe("Renamed");
    expect(body).not.toHaveProperty("credentials");
  });

  it("blocks a sync interval below the database minimum (5) inline and never PATCHes (#8666)", async () => {
    render(<EdrProvidersIntegration />);
    const input = await screen.findByTestId("edr-connection-detection-interval");
    fireEvent.change(input, { target: { value: "3" } });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("edr-connection-interval-error")).toBeInTheDocument();
    const save = screen.getByTestId("edr-connection-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(calls("PATCH")).toHaveLength(0);
    fireEvent.change(input, { target: { value: "5" } });
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByTestId("edr-connection-interval-error")).toBeNull();
    expect(save.disabled).toBe(false);
  });

  it("blocks a sync interval below the minimum in the add form (#8666)", async () => {
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-providers-add"));
    const input = await screen.findByTestId("edr-add-inventory-interval");
    fireEvent.change(input, { target: { value: "4" } });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("edr-add-interval-error")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "5" } });
    expect(input).toHaveAttribute("aria-invalid", "false");
  });

  it("a URL-only edit PATCHes { baseUrl } with no credentials", async () => {
    connections = [conn({ provider: "fakevendor" })];
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-edit-credentials"));
    fireEvent.change(screen.getByTestId("edr-connection-base-url"), { target: { value: " https://new.example.invalid " } });
    fireEvent.click(screen.getByTestId("edr-connection-save"));
    await waitFor(() => expect(calls("PATCH")).toHaveLength(1));
    const body = JSON.parse((calls("PATCH")[0]![1] as RequestInit).body as string);
    expect(body.baseUrl).toBe("https://new.example.invalid");
    expect(body).not.toHaveProperty("credentials");
  });

  it("a second press on Add connection keeps what was typed, and goes to the first field", async () => {
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-providers-add"));
    fireEvent.change(screen.getByTestId("edr-add-cred-apiKey"), { target: { value: "typed-secret" } });
    fireEvent.click(screen.getByTestId("edr-providers-add"));
    expect(screen.getByTestId("edr-add-cred-apiKey")).toHaveValue("typed-secret");
    expect(screen.getByTestId("edr-add-provider")).toHaveFocus();
    // Taken out again, there is nothing to keep.
    fireEvent.change(screen.getByTestId("edr-add-cred-apiKey"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("edr-providers-add"));
    expect(screen.queryByTestId("edr-add-form")).toBeNull();
  });

  it("a new connection stays open while it is being saved: the answer would empty what is typed after a new start", async () => {
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-providers-add"));
    for (const field of ["name", "cred-apiKey", "cred-accountId", "base-url"]) {
      fireEvent.change(screen.getByTestId(`edr-add-${field}`), { target: { value: "x" } });
    }
    let answer: (value: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByTestId("edr-add-submit"));
    expect(screen.getByTestId("edr-add-cancel")).toBeDisabled();
    expect(screen.getByTestId("edr-providers-add")).toBeDisabled();
    answer(res({ error: "No" }, false, 400));
    await waitFor(() => expect(screen.getByTestId("edr-add-cancel")).toBeEnabled());
    expect(screen.getByTestId("edr-add-cred-apiKey")).toHaveValue("x");
  });

  it("Cancel in the credential editor discards typed secrets and the URL", async () => {
    connections = [conn({ provider: "fakevendor" })];
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-edit-credentials"));
    fireEvent.change(screen.getByTestId("edr-connection-cred-apiKey"), { target: { value: "s3cret" } });
    fireEvent.change(screen.getByTestId("edr-connection-base-url"), { target: { value: "https://x.example.invalid" } });
    fireEvent.click(screen.getByTestId("edr-connection-cancel-credentials"));
    expect(screen.queryByTestId("edr-connection-cred-apiKey")).toBeNull();
    fireEvent.click(screen.getByTestId("edr-connection-edit-credentials"));
    expect((screen.getByTestId("edr-connection-cred-apiKey") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("edr-connection-base-url") as HTMLInputElement).value).toBe("");
  });

  it("shows the reauth hint in the test modal when the test result carries reauth", async () => {
    overrides = (url, method) =>
      url === "/edr/connections/c1/test" && method === "POST"
        ? res({ success: false, error: "bad key", reauth: true })
        : undefined;
    render(<EdrProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("edr-connection-test"));
    const modal = await screen.findByTestId("edr-test-modal");
    expect(within(modal).getByTestId("edr-test-reauth-hint")).toBeInTheDocument();
  });

  it("without canManagePartnerWide the connection and its tenants are read-only, even when reauth is required; an endpoint can be linked", async () => {
    canManagePartnerWide = false;
    connections = [conn({ status: "reauth_required" })];
    overrides = (url) => {
      if (url.endsWith("/tenants"))
        return res({
          data: [{
            id: "ten-1", connectionId: "c1", vendorTenantId: "v1", vendorTenantName: "Acme North", orgId: null, orgName: null,
            mappingSource: null, endpointCount: 1, openDetectionCount: 0, lastSeenAt: null, vendorMissingSince: null, lastDetectionSyncAt: null,
          }],
          suggestions: [{ tenantId: "ten-1", orgId: "org-1" }],
          summary: { tenants: 1, unmappedTenants: 1, unmappedEndpointCount: 1 },
        });
      if (url.startsWith("/edr/endpoints"))
        return res({ data: [{
          id: "ep-1", orgId: "org-1", connectionId: "c1", tenantId: "ten-1", tenantName: "Acme North", provider: "bitdefender",
          vendorEndpointId: "ve1", hostname: "ws-01", osName: "Windows 11", health: "healthy", lastSeenAt: null, breezeDeviceId: null,
        }] });
      return undefined;
    };
    render(<EdrProvidersIntegration />);
    expect(await screen.findByTestId("edr-connection-reauth-banner")).toBeInTheDocument();
    await screen.findByTestId("edr-tenant-row-ten-1");
    await screen.findByTestId("edr-endpoint-row-ep-1");
    expect(screen.queryByTestId("edr-connection-reauth")).toBeNull();
    expect(screen.queryByTestId("edr-connection-edit-credentials")).toBeNull();
    expect(screen.queryByTestId("edr-connection-cred-apiKey")).toBeNull();
    expect(screen.queryByTestId("edr-connection-save")).toBeNull();
    expect(screen.queryByTestId("edr-tenant-select-ten-1")).toBeNull();
    expect(screen.queryByTestId("edr-tenant-apply-ten-1")).toBeNull();
    // PUT /edr/endpoints/:id/link asks for devices:write and the device's organization, not for the partner.
    expect(screen.getByTestId("edr-endpoint-link-ep-1")).toBeInTheDocument();
  });
});
