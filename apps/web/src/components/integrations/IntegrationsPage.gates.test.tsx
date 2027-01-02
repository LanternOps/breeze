/** Who sees which entry of the Integrations page, and which panel opens: INTEGRATION_GATES, as in the header search. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fetch: vi.fn(async (_url: string) => new Response(JSON.stringify({ data: [], activeConnection: null }), { status: 200 })),
  read: [] as string[],
  readAccount: vi.fn(async () => undefined),
}));
vi.mock("../../stores/auth", async (original) => ({
  ...(await original<typeof import("../../stores/auth")>()),
  fetchWithAuth: h.fetch,
  fetchAndApplyPreferences: h.readAccount,
}));
// Each panel says that it was opened; a real one would read at that moment.
const panel = vi.hoisted(() => (id: string) => ({
  default: () => {
    h.read.push(id);
    return <div data-testid={`panel-${id}`} />;
  },
}));
vi.mock("../webhooks/WebhooksPage", () => panel("webhooks"));
vi.mock("../psa/PsaConnectionsPage", () => panel("psa"));
vi.mock("./SecurityIntegration", () => panel("sentinelone"));
vi.mock("./HuntressIntegration", () => panel("huntress"));
vi.mock("./EdrProvidersIntegration", () => panel("edr"));
vi.mock("./GoogleWorkspaceIntegration", () => panel("google"));
vi.mock("./M365TenantSection", () => panel("m365"));
vi.mock("./M365ActionsStaleManifestTable", () => ({ default: () => null }));
vi.mock("./BackupProvidersIntegration", () => panel("backup"));
vi.mock("./UnifiIntegration", () => panel("unifi"));
vi.mock("./Pax8Integration", () => panel("pax8"));
vi.mock("../settings/TdSynnexEcExpressPanel", () => panel("tdsynnex-ec"));
vi.mock("../settings/TdSynnexSftpPanel", () => panel("tdsynnex-sftp"));
vi.mock("./AccountingProviderCards", () => panel("accounting"));
vi.mock("./StripePaymentsIntegration", () => panel("stripe"));
vi.mock("./ConnectionHealthPanel", () => panel("overview"));
vi.mock("./ConnectionHealthSettingsCard", () => ({ default: () => null }));

import { useAuthStore } from "../../stores/auth";
import { INTEGRATION_GATES, PALETTE_VIEWS } from "../../lib/palettePages";
import IntegrationsPage from "./IntegrationsPage";

type Scope = "partner" | "system" | "organization";
const token = (scope: Scope) => `x.${btoa(JSON.stringify({ scope, orgId: scope === "organization" ? "org-1" : null, partnerId: "p-1" }))}.x`;

/** `grants` undefined: not loaded yet. `scope` null: no token yet. */
function signIn(grants: string[] | undefined, scope: Scope | null = "partner", canManagePartnerWide = scope !== "organization") {
  useAuthStore.setState({
    user: {
      id: "u-1", canManagePartnerWide,
      permissions: grants?.map((g) => ({ resource: g.split(":")[0], action: g.split(":")[1] })),
    },
    tokens: scope ? { accessToken: token(scope), expiresInSeconds: 900 } : null,
  } as never);
}
const entries = () =>
  within(screen.getByTestId("integrations-nav")).queryAllByRole("link").map((link) => link.getAttribute("href")!.slice(1));
const options = () => [...screen.getByTestId("integrations-nav-select").querySelectorAll("option:not([hidden])")].map((o) => (o as HTMLOptionElement).value);
const open = (hash = "") => {
  window.history.replaceState({}, "", `/integrations${hash}`);
  return render(<IntegrationsPage />);
};

beforeEach(() => {
  h.fetch.mockClear();
  h.readAccount.mockClear();
  h.read.length = 0;
});

const ALL = Object.keys(INTEGRATION_GATES);

// [entry, the right that offers it]
const NEEDS: ReadonlyArray<[string, string]> = [
  ["overview", "organizations:read"], ["psa", "organizations:read"], ["sentinelone", "devices:read"],
  ["edr", "organizations:read"], ["google", "organizations:read"], ["m365", "organizations:read"],
  ["backup", "backup:read"], ["unifi", "billing:manage"], ["pax8", "billing:manage"],
  ["tdsynnex-ec", "catalog:read"], ["tdsynnex-sftp", "catalog:read"], ["accounting", "accounting:read"],
  ["stripe", "billing:manage"], ["webhooks", "webhooks:read"],
];

describe("the entries of the Integrations page", () => {
  it("has the condition of each entry from the table that the search reads", () => {
    signIn(["*:*"]);
    open();
    expect([...entries()].sort()).toEqual([...ALL].sort());
    expect([...options()].sort()).toEqual([...ALL].sort());
    for (const hash of ALL) {
      const found = PALETTE_VIEWS.find((view) => view.href === `/integrations#${hash}`);
      expect(found, hash).toMatchObject(INTEGRATION_GATES[hash as keyof typeof INTEGRATION_GATES]);
    }
  });

  it.each(NEEDS)("%s is listed and opens with %s, and is neither without", (hash, grant) => {
    signIn([grant]);
    const { unmount } = open(`#${hash}`);
    expect(entries()).toContain(hash);
    expect(options()).toContain(hash);
    expect(screen.getByTestId(`panel-${hash}`)).toBeInTheDocument();
    unmount();

    h.read.length = 0;
    h.fetch.mockClear();
    signIn(["tickets:read"]);
    open(`#${hash}`);
    expect(entries()).not.toContain(hash);
    expect(options()).not.toContain(hash);
    expect(screen.getByRole("alert")).toHaveTextContent("Access denied");
    expect(h.read).toEqual([]);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(`#${hash}`);
  });

  it.each(["sentinelone", "huntress", "unifi", "pax8", "accounting", "stripe"])("%s is closed to a partner user of some organizations", (hash) => {
    signIn(["*:*"], "partner", false);
    open(`#${hash}`);
    expect(entries()).not.toContain(hash);
    expect(screen.getByRole("alert")).toHaveTextContent("Access denied");
    expect(h.read).toEqual([]);
  });

  it("lists everything for system scope", () => {
    signIn(["*:*"], "system");
    open("#pax8");
    expect([...entries()].sort()).toEqual([...ALL].sort());
    expect(screen.getByTestId("panel-pax8")).toBeInTheDocument();
  });

  it("lists for an organization's user only what an organization can open", () => {
    signIn(["*:*"], "organization");
    open();
    expect(entries()).toEqual(["psa", "sentinelone", "huntress", "google", "m365", "webhooks"]);
    expect(screen.getByTestId("panel-psa")).toBeInTheDocument();
  });

  it.each(["distributors", "pax8", "accounting", "unifi"])("keeps the text for partner accounts of a link to #%s", (hash) => {
    signIn(["organizations:read"], "organization");
    open(`#${hash}`);
    expect(screen.getByTestId(`${hash === "pax8" ? "distributors" : hash}-org-scope`)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.read).toEqual([]);
  });
});

describe("while something is not known yet", () => {
  it("neither lists an entry nor refuses one without the permissions", () => {
    signIn(undefined);
    open("#pax8");
    expect(entries()).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("panel-pax8")).toBeInTheDocument();

    act(() => signIn(["billing:manage"]));
    expect(entries()).toEqual(["huntress", "unifi", "pax8", "stripe"]);
    expect(screen.getByTestId("panel-pax8")).toBeInTheDocument();
  });

  it("asks once whether the stored permissions are out of date before the refusal stands", () => {
    signIn(["tickets:read"]);
    open("#pax8");
    expect(h.readAccount).toHaveBeenCalledOnce();
    act(() => signIn(["tickets:read", "billing:manage"]));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("panel-pax8")).toBeInTheDocument();
    expect(h.readAccount).toHaveBeenCalledOnce();
  });

  it("does not open the overview, which is for partners, for an organization's user", () => {
    signIn(undefined, "organization");
    open();
    expect(h.read).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => signIn(["*:*"], "organization"));
    expect(screen.getByTestId("panel-psa")).toBeInTheDocument();
    expect(h.read).not.toContain("overview");
  });

  it("does not list or open before the token what it can still close", () => {
    signIn(["*:*"], null);
    open("#pax8");
    expect(entries()).toEqual(["psa", "google", "m365", "webhooks"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(h.read).toEqual([]);

    act(() => signIn(["*:*"]));
    expect(entries()).toContain("pax8");
    expect(screen.getByTestId("panel-pax8")).toBeInTheDocument();
  });
});

describe("where the page starts", () => {
  it("is the first entry that the person can open", () => {
    signIn(["catalog:read"], "partner", false);
    open();
    expect(screen.getByTestId("panel-tdsynnex-ec")).toBeInTheDocument();
    expect(window.location.hash).toBe("");
    expect(h.read).not.toContain("overview");
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("is the first entry of a group that the person can open, when the link names the group", () => {
    signIn(["organizations:read"], "partner", true);
    open("#security");
    expect(screen.getByTestId("panel-huntress")).toBeInTheDocument();
    expect(window.location.hash).toBe("#security");
  });

  it("says no access when the group has no entry for the person", () => {
    signIn(["organizations:read"]);
    open("#distributors");
    expect(screen.getByRole("alert")).toHaveTextContent("Access denied");
    expect(h.read).toEqual([]);
  });

  it("goes on from a refused link by either list, and back", () => {
    signIn(["webhooks:read", "organizations:read"]);
    open("#pax8");
    const select = screen.getByTestId("integrations-nav-select");
    expect(select).toHaveValue("pax8");
    fireEvent.change(select, { target: { value: "webhooks" } });
    expect(screen.getByTestId("panel-webhooks")).toBeInTheDocument();
    act(() => {
      window.history.replaceState({}, "", "/integrations#pax8");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Access denied");
  });
});
