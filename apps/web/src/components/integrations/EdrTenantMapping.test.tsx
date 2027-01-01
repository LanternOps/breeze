import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EDR_INSTALLER_FETCH_ERROR_CODES } from "@breeze/shared";

vi.mock("../../stores/auth", () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const session = vi.hoisted(() => ({ grants: [] as string[], org: true }));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => session.grants.includes(`${resource}:${action}`) }),
}));
vi.mock("@/hooks/useOpensRecords", () => ({ useOpensRecords: () => ({ org: session.org, site: true }) }));
vi.mock("../shared/Toast", () => ({ showToast: vi.fn() }));

import EdrTenantMapping from "./EdrTenantMapping";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);
const res = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: "x", json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const orgs = [
  { id: "org-1", name: "Acme" },
  { id: "org-2", name: "Globex" },
];
const tenant = (o: Record<string, unknown> = {}) => ({
  id: "ten-1", connectionId: "conn-1", vendorTenantId: "v1", vendorTenantName: "Acme North",
  orgId: null, orgName: null, mappingSource: null, endpointCount: 12, openDetectionCount: 3,
  lastSeenAt: null, vendorMissingSince: null, lastDetectionSyncAt: "2026-09-15T11:50:00.000Z", ...o,
});

function route(rows: unknown[], suggestions: unknown[] = []) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init as RequestInit | undefined)?.method ?? "GET";
    if (method === "GET" && url === "/edr/connections/conn-1/tenants") {
      return res({ data: rows, suggestions, summary: { tenants: rows.length, unmappedTenants: 1, unmappedEndpointCount: 12 } });
    }
    return res({ data: {} });
  });
}
const puts = () => fetchMock.mock.calls.filter(([, i]) => (i as RequestInit | undefined)?.method === "PUT");

beforeEach(() => {
  vi.clearAllMocks();
  session.grants = ["organizations:read", "organizations:write"];
  session.org = true;
});
const accept = async () => fireEvent.click(await screen.findByTestId("edr-tenant-remap-confirm"));

describe("EdrTenantMapping", () => {
  it("shows a suggestion badge and does NOT map until Apply is clicked", async () => {
    route([tenant()], [{ tenantId: "ten-1", orgId: "org-2" }]);
    const onChanged = vi.fn();
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={onChanged} />);
    const badge = await screen.findByTestId("edr-tenant-suggestion-ten-1");
    expect(badge.textContent).toContain("Globex");
    expect((screen.getByTestId("edr-tenant-select-ten-1") as HTMLSelectElement).value).toBe("");
    expect(puts()).toHaveLength(0);

    fireEvent.click(screen.getByTestId("edr-tenant-apply-ten-1"));
    await waitFor(() => expect(puts()).toHaveLength(1));
    const [url, init] = puts()[0]!;
    expect(url).toBe("/edr/tenants/ten-1/mapping");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ orgId: "org-2" });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("sends orgId:null when a mapped tenant is set to Unmapped", async () => {
    route([tenant({ orgId: "org-1", orgName: "Acme", mappingSource: "manual" })]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "__unmapped__" } });
    // Without an organization nothing is synced again, so the question does not promise it.
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Removing the mapping for Acme North removes this tenant's synced endpoints from Acme.");
    expect(dialog).toHaveTextContent("detections stay there as detached history");
    expect(dialog).toHaveTextContent(/installer data.*deleted/);
    expect(dialog).toHaveTextContent("Nothing is assigned to a customer until the tenant is mapped again");
    expect(dialog).toHaveTextContent(/new sync.*only what this provider offers/);
    expect(dialog).not.toHaveTextContent("synced again under");
    expect(puts()).toHaveLength(0);
    await accept();
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse((puts()[0]![1] as RequestInit).body as string)).toEqual({ orgId: null });
  });

  it("maps to the chosen org from the select", async () => {
    route([tenant()]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "org-1" } });
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse((puts()[0]![1] as RequestInit).body as string)).toEqual({ orgId: "org-1" });
  });

  it("keeps the question for one tenant open when another was saved meanwhile", async () => {
    route([tenant(), tenant({ id: "ten-2", vendorTenantName: "Globex South", orgId: "org-2", orgName: "Globex", mappingSource: "manual" })]);
    const get = fetchMock.getMockImplementation()!;
    let saved: (r: Response) => void = () => {};
    fetchMock.mockImplementation((input, init) =>
      ((init as RequestInit | undefined)?.method === "PUT" ? new Promise((resolve) => { saved = resolve; }) : get(input, init)));
    const onChanged = vi.fn();
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={onChanged} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "org-1" } });
    await waitFor(() => expect(puts()).toHaveLength(1));
    fireEvent.change(screen.getByTestId("edr-tenant-select-ten-2"), { target: { value: "org-1" } });
    expect(await screen.findByRole("dialog")).toHaveTextContent("Globex South");
    saved(res({ data: {} }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.getByRole("dialog")).toHaveTextContent("Globex South");
  });

  describe("when another person moved the tenant meanwhile", () => {
    const three = [...orgs, { id: "org-3", name: "Initech" }];
    const mapped = (orgId: string | null, name: string | null) => tenant({ orgId, orgName: name, mappingSource: orgId ? "manual" : null });
    const change = async (value: string) => fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value } });
    const show = () => render(<EdrTenantMapping connectionId="conn-1" orgs={three} canManage onChanged={vi.fn()} />);

    it("sends nothing, says so, and asks again with the organization that has it now", async () => {
      route([mapped("org-1", "Acme")]);
      show();
      await change("org-2");
      expect(await screen.findByRole("dialog")).toHaveTextContent("from Acme to Globex");
      route([mapped("org-3", "Initech")]);
      await accept();
      await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("from Initech to Globex"));
      expect(screen.getByRole("dialog")).toHaveTextContent("The organization of Acme North was changed meanwhile. Nothing has been sent.");
      expect(puts()).toHaveLength(0);
      await accept();
      await waitFor(() => expect(puts()).toHaveLength(1));
      expect(JSON.parse((puts()[0]![1] as RequestInit).body as string)).toEqual({ orgId: "org-2" });
    });

    it("asks before it takes a tenant that the list showed without an organization", async () => {
      route([tenant()]);
      show();
      await screen.findByTestId("edr-tenant-select-ten-1");
      route([mapped("org-3", "Initech")]);
      await change("org-2");
      expect(await screen.findByRole("dialog")).toHaveTextContent("from Initech to Globex");
      expect(puts()).toHaveLength(0);
    });

    it.each([["has the chosen organization already", mapped("org-2", "Globex")], ["has none any more", mapped(null, null)]])(
      "closes the question and sends nothing when the tenant %s", async (_what, now) => {
        route([mapped("org-1", "Acme")]);
        show();
        await change("org-2");
        route([now]);
        await accept();
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: "warning", message: expect.stringContaining("Nothing has been sent.") }));
        expect(puts()).toHaveLength(0);
      });

    it("corrects an open question when the list is read again for another tenant", async () => {
      const other = tenant({ id: "ten-2", vendorTenantName: "Globex South" });
      route([mapped("org-1", "Acme"), other]);
      show();
      const get = fetchMock.getMockImplementation()!;
      let saved: (r: Response) => void = () => {};
      fetchMock.mockImplementation((input, init) =>
        ((init as RequestInit | undefined)?.method === "PUT" ? new Promise((resolve) => { saved = resolve; }) : get(input, init)));
      fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-2"), { target: { value: "org-1" } });
      await waitFor(() => expect(puts()).toHaveLength(1));
      await change("org-2");
      route([mapped("org-3", "Initech"), other]);
      saved(res({ data: {} }));
      await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("from Initech to Globex"));
    });

    it("leaves the open question of another tenant alone", async () => {
      const other = tenant({ id: "ten-2", vendorTenantName: "Globex South" });
      route([mapped("org-1", "Acme"), other]);
      show();
      await screen.findByTestId("edr-tenant-select-ten-2");
      let answered: (r: Response) => void = () => {};
      fetchMock.mockImplementation(() => new Promise((resolve) => { answered = resolve; }));
      fireEvent.change(screen.getByTestId("edr-tenant-select-ten-2"), { target: { value: "org-1" } });
      await change("org-2");
      answered(res({ data: [mapped("org-1", "Acme"), { ...other, orgId: "org-3", orgName: "Initech" }], suggestions: [], summary: {} }));
      await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: "warning", message: expect.stringContaining("Globex South") })));
      expect(screen.getByRole("dialog")).toHaveTextContent("Changing the mapping for Acme North from Acme to Globex");
      expect(puts()).toHaveLength(0);
    });

    it("reads the list and does not say that nothing was sent when the answer to the change was lost", async () => {
      route([mapped("org-1", "Acme")]);
      show();
      await change("org-2");
      const get = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((input, init) => {
        if ((init as RequestInit | undefined)?.method !== "PUT") return get(input, init);
        route([mapped("org-2", "Globex")]);
        return Promise.reject(new Error("Failed to fetch"));
      });
      await accept();
      await waitFor(() => expect(screen.getByTestId("edr-tenant-select-ten-1")).toHaveValue("org-2"));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Nothing has been sent") }));
    });

    it("sends nothing when the mapping cannot be read before the request", async () => {
      route([mapped("org-1", "Acme")]);
      show();
      await change("org-2");
      fetchMock.mockResolvedValue(res({}, false, 500));
      await accept();
      await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: "error" })));
      expect(puts()).toHaveLength(0);
      expect(screen.getByRole("dialog")).toHaveTextContent("from Acme to Globex");
    });
  });

  describe("a vendor tenant another connection already maps (#8169)", () => {
    const refuse = (status: number, body: unknown) => {
      route([tenant()]);
      const get = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) =>
        ((init as RequestInit | undefined)?.method === "PUT" ? res(body, false, status) : get(input, init)));
    };
    const pick = async () => {
      const onChanged = vi.fn();
      render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={onChanged} />);
      fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "org-1" } });
      await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
      expect(onChanged).not.toHaveBeenCalled();
      return toastMock.mock.calls[0]![0];
    };

    it("says which connection holds it, in translated copy", async () => {
      refuse(409, { error: "server prose", code: "tenant_mapped_elsewhere", connectionName: "Partner key" });
      expect(await pick()).toMatchObject({
        type: "error",
        message: 'This tenant is already mapped through the connection "Partner key". Unmap it there first.',
      });
    });

    it("keeps the server's own message for every other refusal", async () => {
      refuse(422, { error: "The unassigned-device holding area cannot be a mapping target", code: "HOLDING_ORG" });
      expect(await pick()).toMatchObject({ type: "error", message: "The unassigned-device holding area cannot be a mapping target" });
    });
  });

  it("shows the vendor-missing marker and the summary line", async () => {
    route([tenant({ vendorMissingSince: "2026-09-01T00:00:00.000Z" })]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    expect(await screen.findByTestId("edr-tenant-missing-ten-1")).toBeInTheDocument();
    expect(screen.getByTestId("edr-mapping-summary").textContent).toContain("12");
  });

  describe("installer status (#8170)", () => {
    const statusOf = async (o: Record<string, unknown>) => {
      route([tenant(o)]);
      render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
      await screen.findByTestId("edr-tenant-row-ten-1");
      return screen.queryByTestId("edr-tenant-installer-status-ten-1");
    };

    it("shows ready with the fetch time when material is stored", async () => {
      const status = await statusOf({
        hasInstallerSecret: true, installerFetchedAt: "2026-09-15T11:50:00.000Z", installerFetchError: null,
      });
      expect(status?.textContent).toMatch(/^Installer: ready \(fetched .+\)$/);
    });

    const COPY: Array<[string, string]> = [
      ["packages_api_disabled", "the Packages API is not enabled"],
      ["no_package", "no installation package"],
      ["multiple_packages", "more than one installation package"],
      ["malformed_response", "a link Breeze cannot use"],
      ["url_rejected", "a host Breeze does not allow"],
      ["vendor_error", "the last link refresh failed"],
    ];

    it("covers every fetch error code", () => {
      expect(COPY.map(([code]) => code).sort()).toEqual([...EDR_INSTALLER_FETCH_ERROR_CODES].sort());
    });

    it.each(COPY)("shows the copy for %s", async (code, copy) => {
      const status = await statusOf({ hasInstallerSecret: false, installerFetchedAt: null, installerFetchError: code });
      expect(status?.textContent).toContain(copy);
    });

    it("an error outranks stored material: a kept link is not reported as ready", async () => {
      const status = await statusOf({
        hasInstallerSecret: true, installerFetchedAt: "2026-09-15T11:50:00.000Z", installerFetchError: "vendor_error",
      });
      expect(status?.textContent).toContain("the last link refresh failed");
    });

    it("falls back to generic copy for a code this build does not know", async () => {
      const status = await statusOf({ hasInstallerSecret: false, installerFetchedAt: null, installerFetchError: "new_code" });
      expect(status?.textContent).toBe("Installer link unavailable");
    });

    it("shows nothing for a provider without an installer, or before the first fetch", async () => {
      expect(await statusOf({ hasInstallerSecret: false, installerFetchedAt: null, installerFetchError: null })).toBeNull();
    });
  });

  const shown = () => screen.getAllByTestId(/^edr-tenant-row-/).map((row) => row.getAttribute("data-testid")!.replace("edr-tenant-row-", ""));

  it("sorts by every column that has an order", async () => {
    route([
      tenant({ id: "b", vendorTenantName: "Bravo", endpointCount: 2, openDetectionCount: 9, orgId: "org-2", orgName: "Globex", mappingSource: "manual", lastDetectionSyncAt: "2026-09-15T11:50:00.000Z" }),
      tenant({ id: "a", vendorTenantName: "Alpha", endpointCount: 10, openDetectionCount: 1, orgId: "org-1", orgName: "Acme", mappingSource: "auto_external_code", lastDetectionSyncAt: "2026-09-14T11:50:00.000Z" }),
      tenant({ id: "c", vendorTenantName: "Charlie", endpointCount: 1, openDetectionCount: 5, lastDetectionSyncAt: null }),
    ]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("edr-tenants-conn-1-sort-tenant"));
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.click(screen.getByRole("button", { name: "Sort by Endpoints" }));
    expect(shown()).toEqual(["c", "b", "a"]);
    fireEvent.click(screen.getByTestId("edr-tenants-conn-1-sort-detections"));
    expect(shown()).toEqual(["a", "c", "b"]);
    fireEvent.click(screen.getByTestId("edr-tenants-conn-1-sort-synced"));
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.click(screen.getByTestId("edr-tenants-conn-1-sort-org"));
    expect(shown()).toEqual(["a", "b", "c"]);
    // How a tenant was mapped, and the ones without an organization last.
    fireEvent.click(screen.getByTestId("edr-tenants-conn-1-sort-status"));
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.click(screen.getByTestId("edr-tenants-conn-1-sort-status"));
    expect(shown()).toEqual(["b", "a", "c"]);
  });

  it("has pages, and a question stays open for its own tenant over a change of page", async () => {
    route(Array.from({ length: 60 }, (_, i) => tenant({ id: `t${i}`, vendorTenantName: `Tenant ${i}`, orgId: "org-1", orgName: "Acme", mappingSource: "manual" })));
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-t3"), { target: { value: "org-2" } });
    expect(shown()).toHaveLength(50);
    fireEvent.click(screen.getByTestId("edr-tenants-conn-1-pager-next"));
    expect(shown()).toHaveLength(10);
    expect(screen.getByRole("dialog")).toHaveTextContent("Tenant 3");
    fireEvent.click(screen.getByTestId("edr-tenant-remap-confirm"));
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0]![0]).toBe("/edr/tenants/t3/mapping");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(shown()).toHaveLength(10);
  });

  it("without organizations:write there is no select, and the organization opens its record", async () => {
    session.grants = ["organizations:read"];
    route([tenant({ orgId: "org-1", orgName: "Acme" })], []);
    const { unmount } = render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    expect(await screen.findByRole("link", { name: "Acme" })).toHaveAttribute("href", "/organizations/org-1");
    expect(screen.queryByTestId("edr-tenant-select-ten-1")).toBeNull();
    unmount();
    session.org = false;
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage={false} onChanged={vi.fn()} />);
    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("hides mapping controls when the user cannot manage", async () => {
    route([tenant()], [{ tenantId: "ten-1", orgId: "org-2" }]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage={false} onChanged={vi.fn()} />);
    await screen.findByTestId("edr-tenant-row-ten-1");
    expect(screen.queryByTestId("edr-tenant-select-ten-1")).toBeNull();
    expect(screen.queryByTestId("edr-tenant-apply-ten-1")).toBeNull();
  });

  it("surfaces a load failure rather than an empty list", async () => {
    fetchMock.mockResolvedValue(res({ error: "boom" }, false, 500));
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    expect(await screen.findByTestId("edr-mapping-error")).toBeInTheDocument();
    expect(screen.queryByTestId("edr-mapping-empty")).toBeNull();
  });

  it("toasts exactly once when the mapping PUT fails", async () => {
    fetchMock.mockImplementation(async (_input, init) => {
      if ((init as RequestInit | undefined)?.method === "PUT") return res({ error: "org not found" }, false, 404);
      return res({ data: [tenant()], suggestions: [], summary: { tenants: 1, unmappedTenants: 1, unmappedEndpointCount: 0 } });
    });
    const onChanged = vi.fn();
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={onChanged} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "org-1" } });
    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("does not PUT and keeps the old value when the remap confirm is declined", async () => {
    route([tenant({ orgId: "org-1", orgName: "Acme", mappingSource: "manual" })]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    const select = (await screen.findByTestId("edr-tenant-select-ten-1")) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "org-2" } });
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Change the organization of Acme North?");
    expect(dialog).toHaveTextContent("from Acme to Globex");
    expect(dialog).toHaveTextContent("removes this tenant's synced endpoints from Acme");
    expect(dialog).toHaveTextContent("detections stay there as detached history");
    expect(dialog).toHaveTextContent("Endpoints and recent detections are synced again under Globex");
    // Moving keeps the installer data.
    expect(dialog).not.toHaveTextContent("installer data");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(puts()).toHaveLength(0);
    expect(select.value).toBe("org-1");
  });

  it("PUTs the new org when the remap confirm is accepted", async () => {
    route([tenant({ orgId: "org-1", orgName: "Acme", mappingSource: "manual" })]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "org-2" } });
    expect(puts()).toHaveLength(0);
    await accept();
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse((puts()[0]![1] as RequestInit).body as string)).toEqual({ orgId: "org-2" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the question open when the change is refused, so it can be tried again", async () => {
    route([tenant({ orgId: "org-1", orgName: "Acme", mappingSource: "manual" })]);
    const get = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      ((init as RequestInit | undefined)?.method === "PUT" ? res({ error: "busy" }, false, 503) : get(input, init)));
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "org-2" } });
    await accept();
    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("dialog")).toHaveTextContent("Acme North");
  });

  it("does not prompt when mapping a currently-unmapped tenant", async () => {
    route([tenant()]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    fireEvent.change(await screen.findByTestId("edr-tenant-select-ten-1"), { target: { value: "org-1" } });
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders a fallback option for a mapped org missing from the orgs list", async () => {
    route([tenant({ orgId: "org-gone", orgName: "Old Co", mappingSource: "manual" })]);
    render(<EdrTenantMapping connectionId="conn-1" orgs={orgs} canManage onChanged={vi.fn()} />);
    const select = (await screen.findByTestId("edr-tenant-select-ten-1")) as HTMLSelectElement;
    expect(select.value).toBe("org-gone");
    expect(screen.getByRole("option", { name: "Old Co" })).toBeInTheDocument();
  });
});
