import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import UnifiIntegration from "./UnifiIntegration";
import { fetchWithAuth } from "../../stores/auth";

vi.mock("../../stores/auth", () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock("@/lib/navigation", () => ({ navigateTo: vi.fn() }));
vi.mock("../../lib/authScope", () => ({
  getJwtClaims: vi.fn(() => ({ scope: "partner" })),
  useJwtClaims: () => ({ status: "resolved", claims: { scope: "partner" } }),
  loginPathWithNext: vi.fn(() => "/login"),
}));

const fetchMock = vi.mocked(fetchWithAuth);

function res(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

afterEach(() => vi.clearAllMocks());

describe("restricted Site Manager key notice (#12264)", () => {
  it("shows on the cloud connect screen where the key is entered, linking to the docs", async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(res(url === "/unifi" ? { connected: false } : {})),
    );
    render(<UnifiIntegration />);
    const notice = await screen.findByTestId("unifi-restricted-key-notice");
    expect(notice.textContent).toMatch(/every site/i);
    const link = screen.getByTestId("unifi-restricted-key-notice-link");
    expect(link.getAttribute("href")).toMatch(
      /^https:\/\/docs\.breezermm\.com\/features\/unifi-integration\/#/,
    );
  });

  it("shows on the cloud site-mapping card", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === "/unifi")
        return Promise.resolve(
          res({ connected: true, status: "connected", connectionType: "cloud" }),
        );
      if (url === "/unifi/hosts") return Promise.resolve(res({ hosts: [] }));
      if (url === "/unifi/mappings")
        return Promise.resolve(res({ mappings: [] }));
      if (url.startsWith("/orgs/sites") || url.startsWith("/orgs/organizations"))
        return Promise.resolve(res({ data: [] }));
      return Promise.resolve(res({}));
    });
    render(<UnifiIntegration />);
    await screen.findByTestId("unifi-mapping-card");
    await waitFor(() =>
      expect(screen.getByTestId("unifi-restricted-key-notice")).toBeTruthy(),
    );
  });

  it("is not shown for self-hosted controller connections", async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        res(
          url === "/unifi"
            ? { connected: true, status: "connected", connectionType: "self_hosted" }
            : {},
        ),
      ),
    );
    render(<UnifiIntegration />);
    await screen.findByTestId("unifi-controller-mapping-card");
    expect(screen.queryByTestId("unifi-restricted-key-notice")).toBeNull();
  });
});
