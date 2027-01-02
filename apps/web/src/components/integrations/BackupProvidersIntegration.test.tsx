import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

let scope: "system" | "partner" | "organization" = "partner";
vi.mock("../../lib/authScope", () => ({
  getJwtClaims: () => ({ scope, orgId: null, partnerId: "partner-1" }),
  useJwtClaims: () => ({ status: "resolved", claims: { scope, orgId: null, partnerId: "partner-1" } }),
  loginPathWithNext: () => "/login",
}));
vi.mock("../../stores/auth", () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { canManagePartnerWide: true } }),
}));
vi.mock("@/lib/permissions", () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));
vi.mock("../../stores/orgStore", () => ({
  useOrgStore: (selector: (s: { organizations: Array<{ id: string; name: string }> }) => unknown) =>
    selector({ organizations: [{ id: "org-1", name: "Acme" }] }),
}));

import BackupProvidersIntegration from "./BackupProvidersIntegration";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";

const fetchMock = vi.mocked(fetchWithAuth);
const res = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: "OK", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const conn = {
  id: "conn-1", provider: "cove", name: "Fabrikam MSP Cove", baseUrl: "https://api.backup.management/jsonapi",
  vendorRootName: "Fabrikam MSP", isActive: true, status: "connected", syncIntervalMinutes: 30,
  showProviderNameInPortal: false, lastSyncAt: "2026-09-15T11:50:00.000Z", lastSyncStatus: "success",
  lastSyncError: null, lastSyncCustomers: 3, lastSyncUnmappedCustomers: 1, lastSyncDevices: 40,
  lastSyncUnmappedDevices: 5, lastSyncLinkedDevices: 30, lastSyncAmbiguousDevices: 0, hasCredentials: true,
};

function routeFetch(connections: unknown[] = [conn], customers: unknown[] = []) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init as RequestInit | undefined)?.method ?? "GET";
    if (url === "/backup/providers/connections" && method === "GET") return res({ data: connections });
    if (url.endsWith("/customers")) return res({ data: customers });
    return res({ success: true });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  scope = "partner";
  routeFetch();
});

describe("BackupProvidersIntegration", () => {
  it("lists the partner's connections", async () => {
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-connection-conn-1")).toBeInTheDocument();
  });

  it("shows the partner-only message and queries nothing for an org-scope user", async () => {
    scope = "organization";
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-providers-org-scope")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders the empty state when no provider is connected", async () => {
    routeFetch([]);
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-providers-empty")).toBeInTheDocument();
  });

  it("uses a generic connection-name placeholder, not a real MSP name (sweep F7)", async () => {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    expect(screen.getByTestId("backup-add-name")).toHaveAttribute("placeholder", "Main Cove account");
  });

  it("POSTs a new connection with the credentials blob and refetches", async () => {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");

    fireEvent.click(screen.getByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Second Cove" } });
    fireEvent.change(screen.getByTestId("backup-add-partner-name"), { target: { value: "Fabrikam MSP" } });
    fireEvent.change(screen.getByTestId("backup-add-username"), { target: { value: "breeze-ro" } });
    fireEvent.change(screen.getByTestId("backup-add-password"), { target: { value: "s3cret" } });
    fireEvent.click(screen.getByTestId("backup-add-submit"));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/backup/providers/connections",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    const body = JSON.parse(
      (fetchMock.mock.calls.find(([u, i]) => u === "/backup/providers/connections" && (i as RequestInit)?.method === "POST")![1] as RequestInit).body as string,
    );
    expect(body).toEqual({
      provider: "cove",
      name: "Second Cove",
      showProviderNameInPortal: false,
      credentials: { partnerName: "Fabrikam MSP", username: "breeze-ro", password: "s3cret" },
    });
  });

  it("toggles the password field between masked and plain", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    const field = screen.getByTestId("backup-add-password") as HTMLInputElement;
    expect(field.type).toBe("password");
    fireEvent.click(screen.getByTestId("backup-add-password-toggle"));
    expect((screen.getByTestId("backup-add-password") as HTMLInputElement).type).toBe("text");
  });

  it("a second press on Add connection keeps what was typed, and goes to the first field", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Second Cove" } });
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    expect(screen.getByTestId("backup-add-name")).toHaveValue("Second Cove");
    expect(screen.getByTestId("backup-add-provider")).toHaveFocus();
    // Taken out again, there is nothing to keep.
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    expect(screen.queryByTestId("backup-add-name")).toBeNull();
  });

  it("closed with Cancel, the form is empty and its eye shut when it opens again", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Second Cove" } });
    fireEvent.change(screen.getByTestId("backup-add-password"), { target: { value: "s3cret" } });
    fireEvent.click(screen.getByTestId("backup-add-password-toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("backup-add-password")).toBeNull();
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    expect(screen.getByTestId("backup-add-password")).toHaveValue("");
    expect(screen.getByTestId("backup-add-password")).toHaveAttribute("type", "password");
    expect(screen.getByTestId("backup-add-name")).toHaveValue("");
  });

  it("stays open while it is being saved: the answer would empty what is typed after a new start", async () => {
    let answer: (value: Response) => void = () => {};
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    for (const field of ["name", "partner-name", "username", "password"]) {
      fireEvent.change(screen.getByTestId(`backup-add-${field}`), { target: { value: "x" } });
    }
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByTestId("backup-providers-add")).toBeDisabled();
    await act(async () => answer(res({ error: "No" }, false, 400)));
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled());
    expect(screen.getByTestId("backup-add-password")).toHaveValue("x");
  });

  it("D12: never lets the browser autofill the Cove username/password with the Breeze login", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    expect(screen.getByTestId("backup-add-username")).toHaveAttribute("autoComplete", "off");
    expect(screen.getByTestId("backup-add-password")).toHaveAttribute("autoComplete", "new-password");
  });

  it("#9932: credential labels use the same terms as the help text (API user login name / token)", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    expect(screen.getByText("API user login name")).toBeInTheDocument();
    expect(screen.getByText("API user token")).toBeInTheDocument();
    expect(screen.queryByText("Username")).toBeNull();
    expect(screen.queryByText("Password")).toBeNull();
    expect(screen.getByTestId("backup-add-password-toggle")).toHaveAttribute("aria-label", "Show token");
    const help = screen.getByTestId("backup-add-help").textContent ?? "";
    expect(help).toContain("login name");
    expect(help).toContain("token");
    expect(help).not.toMatch(/as the (username|password)/);
  });

  it("shows the dedicated-user help text on the add form", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    expect(screen.getByTestId("backup-add-help").textContent).toContain("API user");
  });

  it("opens the test-result modal when a card reports a result", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-connection-test"));
    expect(await screen.findByTestId("backup-test-modal")).toBeInTheDocument();
  });

  it("closes the test result with Escape", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-connection-test"));
    await screen.findByTestId("backup-test-modal");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("backup-test-modal")).toBeNull());
  });

  it("keeps typed text on the card while a sync request reads the list again", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.change(await screen.findByTestId("backup-connection-name"), { target: { value: "Typed name" } });
    const base = fetchMock.getMockImplementation()!;
    let answer: ((r: Response) => void) | undefined;
    fetchMock.mockImplementation((input, init) =>
      input === "/backup/providers/connections"
        ? new Promise<Response>((resolve) => { answer = resolve; })
        : base(input, init));
    fireEvent.click(screen.getByTestId("backup-connection-sync"));
    await waitFor(() => expect(answer).toBeDefined());
    await act(async () => undefined);
    expect(screen.getByTestId("backup-connection-name")).toHaveValue("Typed name");
    await act(async () => answer!(res({ data: [conn] })));
    expect(screen.getByTestId("backup-connection-name")).toHaveValue("Typed name");
  });

  it("keeps the newest list when an older answer arrives late", async () => {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");
    const base = fetchMock.getMockImplementation()!;
    let answerOld: (r: Response) => void = () => undefined;
    let reads = 0;
    fetchMock.mockImplementation((input, init) => {
      if (input !== "/backup/providers/connections") return base(input, init);
      reads += 1;
      return reads === 1
        ? new Promise<Response>((resolve) => { answerOld = resolve; })
        : Promise.resolve(res({ data: [{ ...conn, isActive: false }] }));
    });
    fireEvent.click(screen.getByTestId("backup-connection-sync"));
    await waitFor(() => expect(reads).toBe(1));
    await waitFor(() => expect(screen.getByTestId("backup-connection-sync")).toBeEnabled());
    fireEvent.click(screen.getByTestId("backup-connection-sync"));
    await screen.findByTestId("backup-connection-badge-inactive");
    await act(async () => answerOld(res({ data: [conn] })));
    expect(screen.getByTestId("backup-connection-badge-inactive")).toBeInTheDocument();
  });

  it("loads the customer mapping grid for each connection", async () => {
    routeFetch([conn], [
      { id: "cust-1", vendorCustomerId: "9001", vendorCustomerName: "Acme North", vendorLevel: "EndCustomer", vendorExternalCode: null, orgId: null, mappingSource: null, deviceCount: 12, lastSeenAt: null },
    ]);
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-mapping-row-cust-1")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/backup/providers/connections/conn-1/customers");
  });

  it("surfaces a load failure instead of rendering an empty, all-clear list", async () => {
    fetchMock.mockResolvedValue(res({ error: "nope" }, false, 500));
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-providers-error")).toBeInTheDocument();
    expect(screen.queryByTestId("backup-providers-empty")).toBeNull();
  });

  it("offers Add only when the list was read, and reads again on Retry", async () => {
    let answer: (r: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    render(<BackupProvidersIntegration />);
    expect(screen.queryByTestId("backup-providers-add")).toBeNull();
    await act(async () => answer(res({ error: "nope" }, false, 500)));
    expect(screen.getByTestId("backup-providers-error")).toHaveTextContent("Could not load backup connections");
    expect(screen.queryByTestId("backup-providers-add")).toBeNull();

    fireEvent.click(screen.getByTestId("backup-providers-error-retry"));
    expect(await screen.findByTestId("backup-connection-conn-1")).toBeInTheDocument();
    expect(screen.queryByTestId("backup-providers-error")).toBeNull();
    expect(screen.getByTestId("backup-providers-add")).toBeInTheDocument();
  });

  it("offers Add on a list that was read and is empty", async () => {
    routeFetch([]);
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-providers-empty");
    expect(screen.getByTestId("backup-providers-add")).toBeInTheDocument();
  });

  it("draws a refusal as no access, without Retry and without Add", async () => {
    fetchMock.mockResolvedValue(res({ error: "no" }, false, 403));
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-providers-denied")).toBeInTheDocument();
    expect(screen.queryByTestId("backup-providers-error-retry")).toBeNull();
    expect(screen.queryByTestId("backup-providers-add")).toBeNull();
  });

  it("keeps the connections, and what was typed, when reading them again fails, with one Retry", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.change(await screen.findByTestId("backup-connection-name"), { target: { value: "Typed name" } });
    fetchMock.mockImplementation(async (input) =>
      String(input) === "/backup/providers/connections" ? res({ error: "down" }, false, 500) : res({ success: true, data: [] }));
    fireEvent.click(screen.getByTestId("backup-connection-sync"));
    const retry = await screen.findByTestId("backup-providers-stale-retry");
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    expect(screen.getByTestId("backup-connection-name")).toHaveValue("Typed name");
    expect(screen.getByTestId("backup-providers-add")).toBeInTheDocument();
    routeFetch();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId("backup-providers-stale")).toBeNull());
    expect(screen.getByTestId("backup-connection-name")).toHaveValue("Typed name");
  });

  it("surfaces a load failure when a per-connection customer fetch fails, instead of a silently-empty mapping grid", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init as RequestInit | undefined)?.method ?? "GET";
      if (url === "/backup/providers/connections" && method === "GET") return res({ data: [conn] });
      if (url.endsWith("/customers")) return res({ error: "boom" }, false, 500);
      return res({ success: true });
    });
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-customers-error-conn-1")).toHaveTextContent("boom");
    // The connection itself still renders (it loaded fine) — only the mapping
    // grid data is missing — but it must never look like "nothing to map".
    expect(screen.getByTestId("backup-connection-conn-1")).toBeInTheDocument();
    expect(screen.queryByTestId("backup-providers-error")).toBeNull();
    expect(screen.queryByTestId("backup-mapping-row-cust-1")).toBeNull();
    expect(screen.queryByText("No customers discovered yet. Run a sync.")).toBeNull();
  });

  it("keeps the customers of the other connections when one read fails, and Retry reads only the failed one", async () => {
    const customer = { id: "cust-1", vendorCustomerId: "9001", vendorCustomerName: "Acme North", vendorLevel: "EndCustomer", vendorExternalCode: null, orgId: null, mappingSource: null, deviceCount: 12, lastSeenAt: null };
    let fail = true;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/backup/providers/connections") return res({ data: [conn, { ...conn, id: "conn-2", name: "Second" }] });
      if (url.endsWith("/conn-1/customers")) return res({ data: [customer] });
      if (url.endsWith("/conn-2/customers")) return fail ? res({ error: "boom" }, false, 500) : res({ data: [{ ...customer, id: "cust-2" }] });
      return res({ data: [] });
    });
    render(<BackupProvidersIntegration />);
    const retry = await screen.findByTestId("backup-customers-error-conn-2-retry");
    expect(screen.getByTestId("backup-mapping-row-cust-1")).toBeInTheDocument();
    fail = false;
    fetchMock.mockClear();
    fireEvent.click(retry);
    expect(await screen.findByTestId("backup-mapping-row-cust-2")).toBeInTheDocument();
    const customerReads = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.endsWith("/customers"));
    expect(customerReads).toEqual(["/backup/providers/connections/conn-2/customers"]);
  });
});

describe("Dropsuite connections", () => {
  async function openForm() {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    expect(screen.getByTestId("backup-add-provider")).not.toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "dropsuite" } });
  }

  function fillForm() {
    for (const [field, value] of Object.entries({ name: "SaaS backup", "reseller-token": "reseller-secret", "auth-token": "auth-secret", "base-url": "https://dropsuite.us/api/" })) {
      fireEvent.change(screen.getByTestId(`backup-add-${field}`), { target: { value } });
    }
  }

  it("uses a provider-specific connection-name placeholder", async () => {
    await openForm();
    expect(screen.getByTestId("backup-add-name")).toHaveAttribute("placeholder", "Main NinjaOne SaaS Backup account");
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "cove" } });
    expect(screen.getByTestId("backup-add-name")).toHaveAttribute("placeholder", "Main Cove account");
  });

  it("shows masked tokens and requires both tokens and the API URL", async () => {
    await openForm();
    expect(screen.queryByTestId("backup-add-password")).toBeNull();
    expect(screen.getByTestId("backup-add-reseller-token")).toHaveAttribute("type", "password");
    expect(screen.getByTestId("backup-add-auth-token")).toHaveAttribute("type", "password");
    expect(screen.getByTestId("backup-add-base-url")).toBeRequired();
    expect(screen.getByTestId("backup-add-base-url")).toHaveAttribute("placeholder", "https://dropsuite.us/api/");
    expect(screen.getByTestId("backup-add-help")).toHaveTextContent(/read-only reseller access/i);
    expect(screen.getByTestId("backup-add-help")).toHaveTextContent("encrypted");
    fillForm();
    expect(screen.getByTestId("backup-add-submit")).not.toBeDisabled();
    for (const field of ["reseller-token", "auth-token", "base-url"]) {
      fireEvent.change(screen.getByTestId(`backup-add-${field}`), { target: { value: " " } });
      expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
      fillForm();
    }
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "cove" } });
    expect(screen.getByTestId("backup-add-password")).toBeInTheDocument();
    expect(screen.queryByTestId("backup-add-auth-token")).toBeNull();
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
  });

  it("POSTs only Dropsuite credentials with the base URL and portal preference", async () => {
    await openForm();
    fillForm();
    fireEvent.click(screen.getByTestId("backup-add-portal-toggle"));
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/backup/providers/connections", expect.objectContaining({ method: "POST" })));
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(call[1]!.body as string)).toEqual({ provider: "dropsuite", name: "SaaS backup", baseUrl: "https://dropsuite.us/api/", credentials: { resellerToken: "reseller-secret", authToken: "auth-secret" }, showProviderNameInPortal: true });
  });

  it.each([400, 422])("surfaces a %s API validation error and keeps entered values", async (status) => {
    await openForm();
    fillForm();
    fetchMock.mockResolvedValueOnce(res({ error: "API URL is not supported" }, false, status));
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: "error", message: "API URL is not supported" })));
    expect(screen.getByTestId("backup-add-auth-token")).toHaveValue("auth-secret");
  });

  it("passes the provider to customer mapping", async () => {
    routeFetch([{ ...conn, provider: "dropsuite" }], [{ id: "cust-1", vendorCustomerName: "Acme", deviceCount: 2 }]);
    render(<BackupProvidersIntegration />);
    expect(await screen.findByTestId("backup-mapping-count-heading")).toHaveTextContent("Workload types");
  });
});

it("shows Dropsuite guidance in a failed connection-test modal", async () => {
  routeFetch([{ ...conn, provider: "dropsuite" }]);
  render(<BackupProvidersIntegration />);
  await screen.findByTestId("backup-connection-test");
  fetchMock.mockResolvedValueOnce(res({ success: false, error: "Tokens rejected" }));
  fireEvent.click(screen.getByTestId("backup-connection-test"));
  expect(await screen.findByTestId("backup-test-modal")).not.toHaveTextContent("Cove API user");
});

function postedBody(): string {
  const call = fetchMock.mock.calls.find(([u, i]) => u === "/backup/providers/connections" && (i as RequestInit)?.method === "POST");
  return (call![1] as RequestInit).body as string;
}

describe("posted bodies stay byte-identical (raw JSON, including key order)", () => {
  it("Cove", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    for (const [field, value] of Object.entries({ name: " Second Cove ", "partner-name": " Fabrikam MSP ", username: " breeze-ro ", password: " s3cret " })) {
      fireEvent.change(screen.getByTestId(`backup-add-${field}`), { target: { value } });
    }
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/backup/providers/connections", expect.objectContaining({ method: "POST" })));
    expect(postedBody()).toBe('{"provider":"cove","name":"Second Cove","showProviderNameInPortal":false,"credentials":{"partnerName":"Fabrikam MSP","username":"breeze-ro","password":" s3cret "}}');
  });

  it("Dropsuite", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "dropsuite" } });
    for (const [field, value] of Object.entries({ name: " SaaS ", "reseller-token": " r ", "auth-token": " a ", "base-url": " https://dropsuite.us/api/ " })) {
      fireEvent.change(screen.getByTestId(`backup-add-${field}`), { target: { value } });
    }
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/backup/providers/connections", expect.objectContaining({ method: "POST" })));
    expect(postedBody()).toBe('{"provider":"dropsuite","baseUrl":"https://dropsuite.us/api/","name":"SaaS","showProviderNameInPortal":false,"credentials":{"resellerToken":"r","authToken":"a"}}');
  });

  it("requires partner name, login and token for Cove before submit, and rejects a blank token", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Cove" } });
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-password"), { target: { value: "p" } });
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-username"), { target: { value: "u" } });
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-partner-name"), { target: { value: "n" } });
    expect(screen.getByTestId("backup-add-submit")).not.toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-password"), { target: { value: " " } });
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
    expect(screen.getByTestId("backup-add-password")).not.toBeRequired();
    expect(screen.getByTestId("backup-add-username")).not.toBeRequired();
    expect(screen.getByTestId("backup-add-partner-name")).not.toHaveAttribute("autoComplete");
  });
});

describe("Axcient connections", () => {
  async function openForm() {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "axcient" } });
  }

  it("offers the three providers in descriptor order", async () => {
    render(<BackupProvidersIntegration />);
    fireEvent.click(await screen.findByTestId("backup-providers-add"));
    const options = Array.from((screen.getByTestId("backup-add-provider") as HTMLSelectElement).options);
    expect(options.map((o) => o.value)).toEqual(["cove", "dropsuite", "axcient"]);
    expect(options[2]!.textContent).toBe("Axcient x360Recover");
  });

  it("POSTs an Axcient connection with only { apiKey } and no baseUrl", async () => {
    await openForm();
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Main Axcient" } });
    fireEvent.change(screen.getByTestId("backup-add-api-key"), { target: { value: " test-axcient-key-0000 " } });
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/backup/providers/connections", expect.objectContaining({ method: "POST" })));
    expect(JSON.parse(postedBody())).toEqual({
      provider: "axcient",
      name: "Main Axcient",
      showProviderNameInPortal: false,
      credentials: { apiKey: "test-axcient-key-0000" },
    });
  });

  it("shows the Axcient help text naming both product scopes", async () => {
    await openForm();
    const help = screen.getByTestId("backup-add-help").textContent ?? "";
    expect(help).toContain("x360Recover");
    expect(help).toContain("Billing");
    expect(help).toContain("x360Portal");
  });

  it("renders one masked API key field, with no base URL and no Cove or Dropsuite fields", async () => {
    await openForm();
    const key = screen.getByTestId("backup-add-api-key");
    expect(key).toHaveAttribute("type", "password");
    expect(key).toHaveAttribute("autoComplete", "new-password");
    expect(key).toBeRequired();
    expect(screen.queryByTestId("backup-add-api-key-toggle")).toBeNull();
    for (const absent of ["base-url", "partner-name", "username", "password", "password-toggle", "reseller-token", "auth-token"]) {
      expect(screen.queryByTestId(`backup-add-${absent}`)).toBeNull();
    }
    expect(screen.getByTestId("backup-add-name")).toHaveAttribute("placeholder", "Main Axcient account");
  });

  it("requires a name and a non-blank API key", async () => {
    await openForm();
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Main Axcient" } });
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-api-key"), { target: { value: "   " } });
    expect(screen.getByTestId("backup-add-submit")).toBeDisabled();
    fireEvent.change(screen.getByTestId("backup-add-api-key"), { target: { value: "test-axcient-key-0000" } });
    expect(screen.getByTestId("backup-add-submit")).not.toBeDisabled();
  });

  it("does not carry a secret typed for one provider into another provider's body or field", async () => {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Switched" } });
    fireEvent.change(screen.getByTestId("backup-add-password"), { target: { value: "cove-secret" } });
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "dropsuite" } });
    fireEvent.change(screen.getByTestId("backup-add-reseller-token"), { target: { value: "reseller-secret" } });
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "axcient" } });
    expect(screen.getByTestId("backup-add-api-key")).toHaveValue("");
    fireEvent.change(screen.getByTestId("backup-add-api-key"), { target: { value: "test-axcient-key-0000" } });
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/backup/providers/connections", expect.objectContaining({ method: "POST" })));
    const raw = postedBody();
    expect(raw).not.toContain("cove-secret");
    expect(raw).not.toContain("reseller-secret");
    expect(JSON.parse(raw).credentials).toEqual({ apiKey: "test-axcient-key-0000" });
  });

  it("does not post a Dropsuite base URL after switching to a provider without one", async () => {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-name"), { target: { value: "Switched" } });
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "dropsuite" } });
    fireEvent.change(screen.getByTestId("backup-add-base-url"), { target: { value: "https://dropsuite.us/api/" } });
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "axcient" } });
    fireEvent.change(screen.getByTestId("backup-add-api-key"), { target: { value: "test-axcient-key-0000" } });
    fireEvent.click(screen.getByTestId("backup-add-submit"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/backup/providers/connections", expect.objectContaining({ method: "POST" })));
    expect(JSON.parse(postedBody())).not.toHaveProperty("baseUrl");
  });

  it("clears typed credentials when the provider changes, so going back shows an empty secret", async () => {
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-conn-1");
    fireEvent.click(screen.getByTestId("backup-providers-add"));
    fireEvent.change(screen.getByTestId("backup-add-password"), { target: { value: "cove-secret" } });
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "axcient" } });
    fireEvent.change(screen.getByTestId("backup-add-provider"), { target: { value: "cove" } });
    expect(screen.getByTestId("backup-add-password")).toHaveValue("");
  });

  it("shows Axcient guidance in a failed connection-test modal", async () => {
    routeFetch([{ ...conn, provider: "axcient" }]);
    render(<BackupProvidersIntegration />);
    await screen.findByTestId("backup-connection-test");
    fetchMock.mockResolvedValueOnce(res({ success: false, error: "Axcient rejected the API key." }));
    fireEvent.click(screen.getByTestId("backup-connection-test"));
    const modal = await screen.findByTestId("backup-test-modal");
    expect(modal).toHaveTextContent("x360Portal");
    expect(modal).not.toHaveTextContent("Cove API user");
  });
});
