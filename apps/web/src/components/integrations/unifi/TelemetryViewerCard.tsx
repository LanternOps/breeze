// Live per-device PoE health + connected clients viewer (cloud). Split out of
// UnifiIntegration.tsx (#2382) — verbatim move, no behavior change.

import { Fragment, type ReactNode } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { formatUptime } from "@/lib/utils";
import { formatLastSeen } from "@/lib/formatTime";
import { MissingValue } from "../../shared/states/MissingValue";
import { ListPager } from "../../shared/list/ListPager";
import { SortableTh } from "../../shared/SortableTh";
import { useSortedPages } from "../../settings/useSortedPages";
import { joinRadios } from "./telemetryRadios";
import type { SiteGroup, TelemetryClient, TelemetryDevice } from "./unifiTypes";

const NOT_REPORTED = <MissingValue reason="notReported" />;
// null/undefined -> not reported; a measured 0 is preserved.
const num = (v: number | null | undefined, suffix = ""): ReactNode =>
  v == null ? NOT_REPORTED : `${formatNumber(v, { maximumFractionDigits: 2 })}${suffix}`;
const NO_DEVICES: TelemetryDevice[] = [];
const NO_CLIENTS: TelemetryClient[] = [];
const mbps = (bps: number | null | undefined): ReactNode =>
  bps == null ? NOT_REPORTED : `${formatNumber(bps / 1_000_000, { maximumFractionDigits: 2 })} Mbps`;

// Only the clients of a Wi-Fi device are counted.
const noClientCount = (d: TelemetryDevice) =>
  d.wifiCapable === false ? <MissingValue reason="notApplicable" /> : NOT_REPORTED;

interface TelemetryViewerCardProps {
  telemetrySite: string;
  sitesByOrg: SiteGroup[];
  telemetryLoading: boolean;
  telemetryError: string | null;
  telemetry: { devices: TelemetryDevice[]; clients: TelemetryClient[] } | null;
  onLoadTelemetry: (siteId: string) => void;
}

export default function TelemetryViewerCard({
  telemetrySite,
  sitesByOrg,
  telemetryLoading,
  telemetryError,
  telemetry,
  onLoadTelemetry,
}: TelemetryViewerCardProps) {
  const { t } = useTranslation("integrations");
  const linkText = (cl: TelemetryClient) =>
    cl.isWired ? t("unifiIntegration.wired") : cl.ssid ? `Wi-Fi · ${cl.ssid}` : "Wi-Fi";
  // The address holds the tab of the Integrations page, so it holds neither list.
  const deviceList = useSortedPages({
    rows: telemetry?.devices ?? NO_DEVICES,
    testId: "unifi-telemetry-devices",
    inAddress: false,
    valueOf: {
      name: (d) => d.name ?? d.unifiDeviceId,
      mac: (d) => d.mac,
      clients: (d) => d.numClients,
    },
  });
  const clientList = useSortedPages({
    rows: telemetry?.clients ?? NO_CLIENTS,
    testId: "unifi-telemetry-clients",
    inAddress: false,
    valueOf: {
      host: (cl) => cl.hostname,
      ip: (cl) => cl.ipAddress,
      mac: (cl) => cl.mac,
      link: linkText,
      signal: (cl) => cl.signalDbm,
    },
  });
  return (
    <div
      className="rounded-xl border bg-card p-5 shadow-xs"
      data-testid="unifi-telemetry-card"
    >
      <h2 className="text-lg font-semibold">
        {t("unifiIntegration.deepTelemetry")}
      </h2>
      <p className="mb-4 text-sm text-muted-foreground">
        {t("unifiIntegration.livePerDevicePoEHealthAndConnectedClients")}
      </p>
      <label className="block max-w-xs text-sm">
        <span className="text-muted-foreground">
          {t("common:labels.site")}
        </span>
        <select
          value={telemetrySite}
          onChange={(e) => {
            deviceList.resetPage();
            clientList.resetPage();
            void onLoadTelemetry(e.target.value);
          }}
          className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
          data-testid="unifi-telemetry-site"
        >
          <option value="">{t("unifiIntegration.selectSite")}</option>
          {sitesByOrg.map((group) => (
            <optgroup key={group.id} label={group.name}>
              {group.sites.map((site) => (
                <option key={site.id} value={site.id}>
                  {site.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>

      {telemetryLoading ? (
        <div
          className="mt-4 flex items-center gap-2 text-sm text-muted-foreground"
          data-testid="unifi-telemetry-loading"
        >
          <Loader2 className="h-4 w-4 animate-spin" />{" "}
          {t("unifiIntegration.loadingTelemetry")}
        </div>
      ) : telemetryError ? (
        <div
          className="mt-4 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="unifi-telemetry-error"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" /> {telemetryError}
        </div>
      ) : telemetry ? (
        <div className="mt-4 space-y-6">
          <div>
            <h3 className="mb-2 text-sm font-semibold">
              {t("unifiIntegration.devices")}
              {telemetry.devices.length})
            </h3>
            {telemetry.devices.length === 0 ? (
              <p
                className="text-sm text-muted-foreground"
                data-testid="unifi-telemetry-devices-empty"
              >
                {t("unifiIntegration.noDeviceTelemetryYet")}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table
                  className="min-w-full divide-y text-sm"
                  data-testid="unifi-telemetry-devices"
                >
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <SortableTh {...deviceList.column("name", t("common:labels.device"))} className="px-3 py-2" />
                      <SortableTh {...deviceList.column("mac", "MAC")} className="px-3 py-2" />
                      <SortableTh {...deviceList.column("clients", t("unifiIntegration.clients"))} className="px-3 py-2" />
                      <th className="px-3 py-2 font-medium">
                        {t("unifiIntegration.poePorts")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {deviceList.pageRows.map((d) => {
                      const radios = joinRadios(d.radioOverview, d.radioStatistics);
                      const staleAt =
                        d.wifiStatisticsObservedAt ?? d.statisticsLastHeartbeatAt ?? null;
                      const showStale =
                        d.online === false &&
                        ((d.uplinkRxRateBps ?? 0) > 0 || (d.uplinkTxRateBps ?? 0) > 0);
                      return (
                      <Fragment key={d.id}>
                      <tr
                        className={d.isStale ? "text-muted-foreground" : ""}
                        data-testid="unifi-telemetry-device-row"
                      >
                        <td className="px-3 py-2 font-medium">
                          {d.name ?? d.unifiDeviceId}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {d.mac ?? NOT_REPORTED}
                        </td>
                        <td className="px-3 py-2 tabular-nums">
                          {d.numClients ?? noClientCount(d)}
                        </td>
                        <td className="px-3 py-2" data-testid="unifi-telemetry-poe">
                          {/* Ports delivering PoE / PoE-capable ports. The controller
                              reports no delivered power, so no watt figure. */}
                          {Array.isArray(d.poePorts) &&
                          d.poePorts.length > 0
                            ? `${d.poePorts.filter((p) => p.poe_state === "UP").length}/${d.poePorts.length} up`
                            // An empty list: the controller answered, and the device has no PoE port.
                            : <MissingValue reason={Array.isArray(d.poePorts) ? "none" : "notReported"} />}
                          {Array.isArray(d.poePorts) && d.poePorts.length > 0 && d.poeObservedAt && (
                            <span
                              className="block text-xs text-muted-foreground"
                              data-testid="unifi-telemetry-poe-as-of"
                            >
                              {t("unifiIntegration.asOf")} {formatLastSeen(d.poeObservedAt)}
                            </span>
                          )}
                        </td>
                      </tr>
                      <tr data-testid="unifi-telemetry-device-detail">
                        <td colSpan={4} className="px-3 pb-3 text-xs text-muted-foreground">
                          <div className="flex flex-wrap gap-x-4 gap-y-1">
                            <span data-testid="unifi-telemetry-online">
                              {d.online == null
                                ? NOT_REPORTED
                                : d.online
                                  ? t("unifiIntegration.online")
                                  : t("unifiIntegration.offline")}
                            </span>
                            <span data-testid="unifi-telemetry-controller-state">
                              {t("unifiIntegration.controllerState")}: {d.controllerState ?? NOT_REPORTED}
                            </span>
                            <span data-testid="unifi-telemetry-uptime">
                              {t("unifiIntegration.uptime")}: {d.uptimeSeconds == null || d.uptimeSeconds < 0
                                ? NOT_REPORTED
                                : formatUptime(d.uptimeSeconds)}
                            </span>
                            <span data-testid="unifi-telemetry-wireless-clients">
                              {t("unifiIntegration.wirelessClients")}: {d.wirelessClientCount == null ? noClientCount(d) : num(d.wirelessClientCount)}
                            </span>
                            <span data-testid="unifi-telemetry-cpu">
                              {t("unifiIntegration.cpu")}: {num(d.cpuPct, "%")}
                            </span>
                            <span data-testid="unifi-telemetry-mem">
                              {t("unifiIntegration.memory")}: {num(d.memPct, "%")}
                            </span>
                            <span data-testid="unifi-telemetry-uplink">
                              {t("unifiIntegration.uplinkRx")}: {mbps(d.uplinkRxRateBps)} ·{" "}
                              {t("unifiIntegration.uplinkTx")}: {mbps(d.uplinkTxRateBps)}
                            </span>
                          </div>
                          {showStale && (
                            <p className="mt-1" data-testid="unifi-telemetry-stale-uplink">
                              {t("unifiIntegration.lastReportedStale")}
                              {staleAt ? ` · ${formatLastSeen(staleAt)}` : ""}
                            </p>
                          )}
                          {!showStale && d.isStale === true && staleAt && (
                            <p className="mt-1" data-testid="unifi-telemetry-as-of">
                              {t("unifiIntegration.asOf")} {formatLastSeen(staleAt)}
                            </p>
                          )}
                          {d.wifiCapable === true && radios.length > 0 && (
                            <ul className="mt-1 space-y-0.5" data-testid="unifi-telemetry-radios">
                              {radios.map((r, i) => (
                                <li key={`${r.frequencyGHz}-${i}`} data-testid="unifi-telemetry-radio">
                                  {num(r.frequencyGHz, " GHz")} · {t("unifiIntegration.channel")}{" "}
                                  {r.channel ?? NOT_REPORTED} · {t("unifiIntegration.width")}{" "}
                                  {num(r.channelWidthMHz, " MHz")} · {t("unifiIntegration.wlanStandard")}{" "}
                                  {r.wlanStandard ?? NOT_REPORTED} · {t("unifiIntegration.txRetries")}{" "}
                                  <span data-testid="unifi-telemetry-radio-retries">
                                    {num(r.txRetriesPct, "%")}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                      </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {deviceList.pager && <ListPager {...deviceList.pager} />}
          </div>
          <div>
            <h3 className="mb-2 text-sm font-semibold">
              {t("unifiIntegration.clients2")}
              {telemetry.clients.length})
            </h3>
            {telemetry.clients.length === 0 ? (
              <p
                className="text-sm text-muted-foreground"
                data-testid="unifi-telemetry-clients-empty"
              >
                {t("unifiIntegration.noClientsReported")}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table
                  className="min-w-full divide-y text-sm"
                  data-testid="unifi-telemetry-clients"
                >
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <SortableTh {...clientList.column("host", t("unifiIntegration.host"))} className="px-3 py-2" />
                      <SortableTh {...clientList.column("ip", "IP")} className="px-3 py-2" />
                      <SortableTh {...clientList.column("mac", "MAC")} className="px-3 py-2" />
                      <SortableTh {...clientList.column("link", t("unifiIntegration.link"))} className="px-3 py-2" />
                      <SortableTh {...clientList.column("signal", t("unifiIntegration.signal"))} className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {clientList.pageRows.map((cl) => (
                      <tr
                        key={cl.id}
                        className={
                          cl.isStale ? "text-muted-foreground" : ""
                        }
                        data-testid="unifi-telemetry-client-row"
                      >
                        <td className="px-3 py-2 font-medium">
                          {cl.hostname ?? NOT_REPORTED}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {cl.ipAddress ?? NOT_REPORTED}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {cl.mac}
                        </td>
                        <td className="px-3 py-2">
                          {linkText(cl)}
                        </td>
                        <td className="px-3 py-2 tabular-nums">
                          {cl.signalDbm != null
                            ? `${cl.signalDbm} dBm`
                            : <MissingValue reason={cl.isWired ? "notApplicable" : "notReported"} />}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {clientList.pager && <ListPager {...clientList.pager} />}
          </div>
        </div>
      ) : null}
    </div>
  );
}
