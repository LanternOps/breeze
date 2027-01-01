import { describe, it, expect } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import TelemetryViewerCard from "./TelemetryViewerCard";
import { joinRadios } from "./telemetryRadios";
import type { TelemetryClient, TelemetryDevice } from "./unifiTypes";

const base: TelemetryDevice = {
  id: "d1",
  unifiDeviceId: "u1",
  name: "AP-1",
  mac: "aa:bb",
  uptimeSeconds: 90000,
  numClients: 3,
  isStale: false,
  poePorts: null,
};

function renderCard(
  device: Partial<TelemetryDevice>,
  over: { loading?: boolean; error?: string | null; empty?: boolean } = {},
) {
  return render(
    <TelemetryViewerCard
      telemetrySite="s1"
      sitesByOrg={[]}
      telemetryLoading={over.loading ?? false}
      telemetryError={over.error ?? null}
      telemetry={{ devices: over.empty ? [] : [{ ...base, ...device }], clients: [] }}
      onLoadTelemetry={() => {}}
    />,
  );
}

describe("joinRadios", () => {
  it("joins when frequency is unique on both sides", () => {
    const rows = joinRadios(
      [{ frequencyGHz: 5, channel: 36, channelWidthMHz: 80, wlanStandard: "ax" }],
      [{ frequencyGHz: 5, txRetriesPct: 0 }],
    );
    expect(rows).toEqual([
      { frequencyGHz: 5, channel: 36, channelWidthMHz: 80, wlanStandard: "ax", txRetriesPct: 0 },
    ]);
  });
  it("does not join duplicated frequencies; never by position", () => {
    const rows = joinRadios(
      [
        { frequencyGHz: 5, channel: 36, channelWidthMHz: 80, wlanStandard: "ax" },
        { frequencyGHz: 5, channel: 100, channelWidthMHz: 40, wlanStandard: "ax" },
      ],
      [{ frequencyGHz: 5, txRetriesPct: 7 }],
    );
    expect(rows).toHaveLength(3);
    expect(rows.slice(0, 2).every((r) => r.txRetriesPct === null)).toBe(true);
    expect(rows[2]).toMatchObject({ frequencyGHz: 5, txRetriesPct: 7, channel: null });
  });
  it("keeps unpaired overview radios without retries and unpaired stats alone", () => {
    const rows = joinRadios(
      [{ frequencyGHz: 2.4, channel: 1, channelWidthMHz: 20, wlanStandard: "n" }],
      [{ frequencyGHz: 6, txRetriesPct: 2 }],
    );
    expect(rows[0]).toMatchObject({ frequencyGHz: 2.4, txRetriesPct: null });
    expect(rows[1]).toMatchObject({ frequencyGHz: 6, txRetriesPct: 2, channel: null });
  });
  it("tolerates null/undefined inputs", () => {
    expect(joinRadios(null, undefined)).toEqual([]);
  });
});

describe("TelemetryViewerCard", () => {
  // #7271: the controller reports PoE standard/type/enabled/state per port but
  // no delivered power, so the cell counts ports delivering PoE and never shows
  // a watt figure.
  it("counts ports delivering PoE and shows no invented power", () => {
    renderCard({
      poePorts: [
        { port_idx: 3, up: true, link_speed_mbps: 100, poe_standard: "802.3bt", poe_type: 4, poe_enabled: true, poe_state: "UP" },
        { port_idx: 8, up: true, link_speed_mbps: 1000, poe_standard: "802.3bt", poe_type: 4, poe_enabled: false, poe_state: "DOWN" },
      ],
    });
    const cell = screen.getByTestId("unifi-telemetry-poe");
    expect(cell).toHaveTextContent("1/2 up");
    expect(cell.textContent).not.toMatch(/W/);
    expect(screen.queryByTestId("unifi-telemetry-poe-as-of")).toBeNull();
  });

  // PoE is read in a window that rotates across polls and is kept between
  // visits, so the card says when it was last read.
  it("shows when the PoE ports were last read", () => {
    renderCard({
      poePorts: [{ port_idx: 3, poe_state: "UP" }],
      poeObservedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    });
    expect(screen.getByTestId("unifi-telemetry-poe-as-of")).toHaveTextContent(/As of .+/);
  });

  it("tells PoE ports that were not read from a device without any", () => {
    renderCard({ poePorts: null });
    expect(screen.getByTestId("unifi-telemetry-poe").textContent).toBe("—Not reported");
    renderCard({ poePorts: [] });
    expect(screen.getAllByTestId("unifi-telemetry-poe")[1]!.textContent).toBe("None");
  });

  it("says absent values were not reported and never invents 0", () => {
    renderCard({ uptimeSeconds: null });
    expect(screen.getByTestId("unifi-telemetry-online").textContent).toBe("—Not reported");
    expect(screen.getByTestId("unifi-telemetry-cpu").textContent).toBe("CPU: —Not reported");
    expect(screen.getByTestId("unifi-telemetry-mem").textContent).toBe("Memory: —Not reported");
    expect(screen.getByTestId("unifi-telemetry-wireless-clients")).toHaveTextContent(": —Not reported");
    expect(screen.getByTestId("unifi-telemetry-uptime")).toHaveTextContent(": —Not reported");
    expect(screen.queryByTestId("unifi-telemetry-stale-uplink")).toBeNull();
  });

  it("renders measured zeros as 0 and the exact 'wireless clients' label", () => {
    renderCard({
      online: true,
      wifiCapable: true,
      controllerState: "ONLINE",
      cpuPct: 0,
      memPct: 0,
      wirelessClientCount: 0,
      radioOverview: [{ frequencyGHz: 5, channel: 36, channelWidthMHz: 80, wlanStandard: "ax" }],
      radioStatistics: [{ frequencyGHz: 5, txRetriesPct: 0 }],
    });
    expect(screen.getByTestId("unifi-telemetry-online")).toHaveTextContent("Online");
    expect(screen.getByTestId("unifi-telemetry-wireless-clients")).toHaveTextContent(
      "wireless clients: 0",
    );
    expect(screen.getByTestId("unifi-telemetry-cpu")).toHaveTextContent("CPU: 0%");
    expect(screen.getByTestId("unifi-telemetry-mem")).toHaveTextContent("Memory: 0%");
    expect(screen.getByTestId("unifi-telemetry-radio-retries")).toHaveTextContent("0%");
    const radio = screen.getByTestId("unifi-telemetry-radio");
    expect(within(radio).getByText(/36/)).toBeTruthy();
  });

  it("shows last reported / stale + time for offline AP with positive uplink rate", () => {
    renderCard({
      online: false,
      uplinkRxRateBps: 5_000_000,
      uplinkTxRateBps: 0,
      wifiStatisticsObservedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    });
    expect(screen.getByTestId("unifi-telemetry-online")).toHaveTextContent("Offline");
    const stale = screen.getByTestId("unifi-telemetry-stale-uplink");
    expect(stale).toHaveTextContent("Last reported / stale");
    expect(stale.textContent).toMatch(/·\s*\S+/);
    expect(screen.getByTestId("unifi-telemetry-uplink")).toHaveTextContent("Uplink TX: 0 Mbps");
  });

  it("no stale label when offline with zero/absent uplink or when online", () => {
    renderCard({ online: false, uplinkRxRateBps: 0, uplinkTxRateBps: null });
    expect(screen.queryByTestId("unifi-telemetry-stale-uplink")).toBeNull();
  });

  const radioFixture = {
    radioOverview: [{ frequencyGHz: 5, channel: 36, channelWidthMHz: 80, wlanStandard: "ax" }],
    radioStatistics: [{ frequencyGHz: 5, txRetriesPct: 0 }],
  };

  it("hides the radio line for non wifi-capable devices (false/undefined)", () => {
    const a = renderCard({ wifiCapable: false, ...radioFixture });
    expect(screen.queryByTestId("unifi-telemetry-radios")).toBeNull();
    a.unmount();
    renderCard({ ...radioFixture });
    expect(screen.queryByTestId("unifi-telemetry-radios")).toBeNull();
  });

  it("shows the radio line for wifi-capable AP with radios", () => {
    renderCard({ wifiCapable: true, ...radioFixture });
    expect(screen.getByTestId("unifi-telemetry-radios")).toBeTruthy();
  });

  it("shows 'As of' + time when the row is stale and not the offline-uplink case", () => {
    renderCard({
      online: true,
      isStale: true,
      wifiStatisticsObservedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    const asOf = screen.getByTestId("unifi-telemetry-as-of");
    expect(asOf).toHaveTextContent(/^As of\s+\S+/);
    expect(screen.queryByTestId("unifi-telemetry-stale-uplink")).toBeNull();
  });

  it("offline + positive uplink keeps lastReportedStale and not the as-of label", () => {
    renderCard({
      online: false,
      isStale: true,
      uplinkRxRateBps: 1_000_000,
      wifiStatisticsObservedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(screen.getByTestId("unifi-telemetry-stale-uplink")).toHaveTextContent(
      "Last reported / stale",
    );
    expect(screen.queryByTestId("unifi-telemetry-as-of")).toBeNull();
  });

  it("shows neither label when not stale", () => {
    renderCard({
      online: true,
      isStale: false,
      wifiStatisticsObservedAt: new Date().toISOString(),
    });
    expect(screen.queryByTestId("unifi-telemetry-as-of")).toBeNull();
    expect(screen.queryByTestId("unifi-telemetry-stale-uplink")).toBeNull();
  });

  it("keeps loading / error / empty states", () => {
    const a = renderCard({}, { loading: true });
    expect(screen.getByTestId("unifi-telemetry-loading")).toBeTruthy();
    a.unmount();
    const b = renderCard({}, { error: "boom" });
    expect(screen.getByTestId("unifi-telemetry-error")).toHaveTextContent("boom");
    b.unmount();
    renderCard({}, { empty: true });
    expect(screen.getByTestId("unifi-telemetry-devices-empty")).toBeTruthy();
  });
});

describe("TelemetryViewerCard — a value that is missing", () => {
  const client: TelemetryClient = {
    id: "c1", mac: "cc:dd", hostname: null, ipAddress: null, connectedDeviceId: null,
    isWired: false, ssid: "Office", signalDbm: null, isStale: false,
  };
  const signalOf = (over: Partial<TelemetryClient>) => {
    const { container, unmount } = render(
      <TelemetryViewerCard telemetrySite="s1" sitesByOrg={[]} telemetryLoading={false} telemetryError={null}
        telemetry={{ devices: [], clients: [{ ...client, ...over }] }} onLoadTelemetry={() => {}} />,
    );
    const cells = [...container.querySelectorAll('[data-testid="unifi-telemetry-client-row"] td')].map((c) => c.textContent);
    unmount();
    return cells;
  };

  it("says a wired client has no signal, and a Wi-Fi client did not report its own", () => {
    expect(signalOf({ isWired: true }).at(-1)).toBe("—Not applicable");
    expect(signalOf({}).at(-1)).toBe("—Not reported");
    expect(signalOf({}).slice(0, 2)).toEqual(["—Not reported", "—Not reported"]);
  });

  it("says a device without Wi-Fi has no wireless clients to count", () => {
    renderCard({ wifiCapable: false, wirelessClientCount: null, numClients: null });
    expect(screen.getByTestId("unifi-telemetry-device-row").querySelectorAll("td")[2]!.textContent).toBe("—Not applicable");
    expect(screen.getByTestId("unifi-telemetry-wireless-clients")).toHaveTextContent(": —Not applicable");
  });

  it("says a MAC, a client count and an uptime below zero were not reported, and keeps a count of 0", () => {
    renderCard({ mac: null, numClients: null, uptimeSeconds: -1 });
    const cells = [...screen.getByTestId("unifi-telemetry-device-row").querySelectorAll("td")].map((c) => c.textContent);
    expect(cells.slice(1, 3)).toEqual(["—Not reported", "—Not reported"]);
    expect(screen.getByTestId("unifi-telemetry-uptime")).toHaveTextContent(": —Not reported");
    renderCard({ numClients: 0 });
    expect(screen.getAllByTestId("unifi-telemetry-device-row")[1]!.querySelectorAll("td")[2]!.textContent).toBe("0");
  });

  describe("sorting and pages", () => {
    const client = (over: Partial<TelemetryClient>): TelemetryClient => ({
      id: "c", hostname: "c", ipAddress: null, mac: "aa", isWired: true, ssid: null, signalDbm: null, isStale: false, ...over,
    } as TelemetryClient);
    const show = (devices: TelemetryDevice[], clients: TelemetryClient[]) => render(
      <TelemetryViewerCard telemetrySite="s1" sitesByOrg={[]} telemetryLoading={false} telemetryError={null}
        telemetry={{ devices, clients }} onLoadTelemetry={() => {}} />,
    );
    const first = (testId: string) => screen.getAllByTestId(testId).map((tr) => tr.querySelector("td")!.textContent);

    it("sorts the devices and keeps the details of each one under it", () => {
      show([
        { ...base, id: "b", name: "Bravo", numClients: 10, cpuPct: 20 },
        { ...base, id: "a", name: "Alpha", numClients: 9, cpuPct: 10 },
      ], []);
      fireEvent.click(screen.getByTestId("unifi-telemetry-devices-sort-name"));
      expect(first("unifi-telemetry-device-row")).toEqual(["Alpha", "Bravo"]);
      expect(screen.getAllByTestId("unifi-telemetry-cpu").map((e) => e.textContent)).toEqual([expect.stringContaining("10%"), expect.stringContaining("20%")]);
      fireEvent.click(screen.getByTestId("unifi-telemetry-devices-sort-clients"));
      expect(first("unifi-telemetry-device-row")).toEqual(["Alpha", "Bravo"]);
      fireEvent.click(screen.getByTestId("unifi-telemetry-devices-sort-clients"));
      expect(first("unifi-telemetry-device-row")).toEqual(["Bravo", "Alpha"]);
    });

    it("sorts the clients by name, address, link and signal", () => {
      show([], [
        client({ id: "1", hostname: "Bravo", ipAddress: "10.0.0.10", isWired: false, ssid: "Guest", signalDbm: -40 }),
        client({ id: "2", hostname: "Alpha", ipAddress: "10.0.0.9", isWired: false, ssid: "Office", signalDbm: -70 }),
        client({ id: "3", hostname: null, ipAddress: null, isWired: true }),
      ]);
      const ids = () => screen.getAllByTestId("unifi-telemetry-client-row").map((tr) => tr.querySelectorAll("td")[1]!.textContent);
      fireEvent.click(screen.getByTestId("unifi-telemetry-clients-sort-host"));
      expect(ids().slice(0, 2)).toEqual(["10.0.0.9", "10.0.0.10"]);
      fireEvent.click(screen.getByTestId("unifi-telemetry-clients-sort-ip"));
      expect(ids().slice(0, 2)).toEqual(["10.0.0.9", "10.0.0.10"]);
      fireEvent.click(screen.getByTestId("unifi-telemetry-clients-sort-link"));
      expect(ids().slice(0, 2)).toEqual(["10.0.0.10", "10.0.0.9"]);
      fireEvent.click(screen.getByTestId("unifi-telemetry-clients-sort-signal"));
      expect(ids().slice(0, 2)).toEqual(["10.0.0.9", "10.0.0.10"]);
    });

    it("has pages of devices and of clients", () => {
      show(
        Array.from({ length: 60 }, (_, i) => ({ ...base, id: `d${i}`, name: `AP ${i}` })),
        Array.from({ length: 70 }, (_, i) => client({ id: `c${i}` })),
      );
      expect(first("unifi-telemetry-device-row")).toHaveLength(50);
      fireEvent.click(screen.getByTestId("unifi-telemetry-devices-pager-next"));
      expect(first("unifi-telemetry-device-row")).toHaveLength(10);
      expect(first("unifi-telemetry-client-row")).toHaveLength(50);
      fireEvent.click(screen.getByTestId("unifi-telemetry-clients-pager-next"));
      expect(first("unifi-telemetry-client-row")).toHaveLength(20);
    });
  });
});
