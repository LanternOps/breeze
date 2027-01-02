import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Notifications and Monitoring tabs are gone: their hashes (old bookmarks)
// open the overview and nothing calls the endpoints announced for removal.
// No child of the retired tabs is stubbed, so a returning panel would fetch.
const fetchWithAuth = vi.hoisted(() =>
  vi.fn(async (_url: string) => new Response(JSON.stringify({ data: {} }), { status: 200 })),
);

vi.mock("../../stores/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../stores/auth")>()),
  fetchWithAuth,
}));
vi.mock("../../lib/authScope", () => ({
  getJwtClaims: () => ({ scope: "partner", orgId: null, partnerId: "partner-1" }),
  useJwtClaims: () => ({ status: "resolved", claims: { scope: "partner", orgId: null, partnerId: "partner-1" } }),
  loginPathWithNext: () => "/login",
}));
vi.mock("../../lib/permissions", async (importActual) => ({
  ...(await importActual<typeof import("../../lib/permissions")>()),
  usePermissions: () => ({ permissions: [{ resource: "*", action: "*" }], can: () => true }),
}));
vi.mock("./ConnectionHealthPanel", () => ({
  default: () => <div data-testid="stub-overview" />,
}));
vi.mock("./ConnectionHealthSettingsCard", () => ({ default: () => <div /> }));
vi.mock("./useConnectionHealth", () => ({
  useConnectionHealth: () => ({ state: { kind: "loading" } }),
}));

import IntegrationsPage from "./IntegrationsPage";

describe("IntegrationsPage — retired tabs", () => {
  beforeEach(() => {
    fetchWithAuth.mockClear();
    window.location.hash = "";
  });
  afterEach(() => {
    window.location.hash = "";
  });

  it("does not list Notifications or Monitoring", () => {
    render(<IntegrationsPage />);
    const nav = within(screen.getByTestId("integrations-nav"));
    expect(nav.getByRole("link", { name: "Webhooks" })).toBeTruthy();
    expect(nav.queryByRole("link", { name: "Notifications" })).toBeNull();
    expect(nav.queryByRole("link", { name: "Monitoring" })).toBeNull();
  });

  it.each(["#notifications", "#monitoring"])("falls back to the overview from %s", (hash) => {
    window.location.hash = hash;
    render(<IntegrationsPage />);
    expect(screen.getByTestId("stub-overview")).toBeTruthy();
    const requested = fetchWithAuth.mock.calls.map(([url]) => String(url));
    expect(requested.filter((url) => /^\/integrations\/(communication|monitoring)/.test(url))).toEqual([]);
  });
});
