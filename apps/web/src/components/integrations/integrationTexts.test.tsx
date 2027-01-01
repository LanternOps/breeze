import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The integration cards in another language: no English sentence and no stored
// code may be left between the translated words.
const fetchWithAuth = vi.fn();
vi.mock("../../stores/auth", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
  resolveApiOrigin: vi.fn(() => "https://breeze.example.com"),
}));
const claims = { scope: "partner", orgId: null, partnerId: "partner-1" };
vi.mock("../../lib/authScope", () => ({
  loginPathWithNext: () => "/login",
  getJwtClaims: () => claims,
  useJwtClaims: () => ({ status: "resolved", claims }),
}));

import { i18n, loadLocale } from "@/lib/i18n";
import { useOrgStore } from "../../stores/orgStore";
import GoogleWorkspaceIntegration from "./GoogleWorkspaceIntegration";
import HuntressIntegration from "./HuntressIntegration";
import M365Integration from "./M365Integration";
import Pax8Integration from "./Pax8Integration";
import SecurityIntegration from "./SecurityIntegration";
import SyncHistoryCard from "./unifi/SyncHistoryCard";
import ControllersCard from "./unifi/ControllersCard";
import type { SyncRun, UnifiCollector } from "./unifi/unifiTypes";

const res = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, statusText: "Error", json: async () => body }) as unknown as Response;

beforeAll(async () => {
  await loadLocale("de-DE");
  await i18n.changeLanguage("de-DE");
});
afterAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  fetchWithAuth.mockReset();
  useOrgStore.setState({ currentOrgId: "org-1", allOrgs: false });
});
afterEach(cleanup);

describe("integration cards in German", () => {
  it.each([
    ["Microsoft 365", M365Integration, "Verbindung konnte nicht geladen werden (500): Boom"],
    ["Google Workspace", GoogleWorkspaceIntegration, "Verbindung konnte nicht geladen werden (500): Boom"],
    ["Pax8", Pax8Integration, "Pax8-Integration konnte nicht geladen werden (500): Boom"],
  ])("%s says in the reader's language that it could not be read", async (_name, Card, text) => {
    fetchWithAuth.mockImplementation(async () => res({ error: "Boom" }, 500));
    render(<Card />);
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
  });

  it.each([
    ["Huntress", HuntressIntegration, "Huntress-Integration konnte nicht geladen werden (500)"],
    ["SentinelOne", SecurityIntegration, "SentinelOne-Integration konnte nicht geladen werden (500)"],
  ])("%s names the failed read when the server gives no reason", async (_name, Card, text) => {
    fetchWithAuth.mockImplementation(async () => res({}, 500));
    render(<Card />);
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
  });

  it("shows Huntress incidents with a status in words, and an unknown one as it is stored", async () => {
    const incident = (id: string, status: string) => ({ id, title: `Incident ${id}`, severity: "high", status, reportedAt: null });
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === "/huntress/integration") {
        return res({ data: { id: "h1", partnerId: "partner-1", name: "Huntress", accountId: "a", isActive: true, lastSyncAt: null, lastSyncStatus: null, lastSyncError: null, hasWebhookSecret: false } });
      }
      if (url.startsWith("/huntress/incidents")) return res({ data: [incident("1", "in_progress"), incident("2", "vendor_state")] });
      if (url === "/huntress/status") return res({ coverage: null, incidents: null });
      return res({ data: [], pagination: { page: 1, limit: 100, total: 0 } });
    });
    render(<HuntressIntegration />);
    expect((await screen.findByText("Incident 1")).parentElement).toHaveTextContent("In Bearbeitung");
    expect(screen.getByText("Incident 2").parentElement).toHaveTextContent("vendor_state");
    expect(screen.queryByText("Never")).toBeNull();
  });

  it("shows UniFi runs with their trigger and result in words", () => {
    const run = {
      id: "r1", trigger: "scheduled", status: "partial", startedAt: "2026-06-18T12:00:00.000Z", finishedAt: null,
      hostsSeen: 1, devicesCreated: 0, devicesUpdated: 0, devicesUnchanged: 0, devicesRemoved: 0, error: null,
    } as SyncRun;
    render(<SyncHistoryCard syncRuns={[run]} />);
    expect(screen.getByTestId("unifi-history-status")).toHaveTextContent("Teilweise");
    expect(screen.getByText("Geplant")).toBeInTheDocument();
  });

  it("shows the state of a UniFi controller in words", () => {
    const collector = {
      id: "c1", unifiHostId: null, siteId: "s1", collectorDeviceId: "d1", controllerUrl: "https://controller.example.com",
      isEnabled: true, status: "firmware_too_old", firmwareOk: false, lastPollAt: null, lastPollStatus: null, lastPollError: null,
    } as UnifiCollector;
    render(
      <ControllersCard
        selfHostedCollectors={[collector]}
        controllerDraft={{ controllerUrl: "", collectorDeviceId: "", siteId: "", apiKey: "" }}
        setControllerDraft={vi.fn()} sitesByOrg={[]} agents={[]} agentsTruncated={false}
        translateDeviceStatus={(s) => s} registeringController={false} onRegisterController={vi.fn()}
      />,
    );
    expect(screen.getByTestId("unifi-controller-status")).toHaveTextContent("Firmware zu alt");
  });
});
