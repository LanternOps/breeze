import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Loader2,
  Play,
  Timer,
  XCircle,
} from "lucide-react";
import { fetchWithAuth } from "@/stores/auth";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { friendlyFetchError } from "@/lib/utils";
import { runAction } from "@/lib/runAction";
import { showToast } from "../shared/Toast";
import { useDeviceOptions } from "../../hooks/useDeviceOptions";
import { DeviceOptionPicker } from "../filters/DeviceOptionPicker";
import AccessDenied from "../shared/AccessDenied";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState, LoadingState, MissingValue, StateRegion } from "../shared/states";
import ProgressBar, {
  ProgressItemList,
  type ProgressItem,
} from "../shared/ProgressBar";
import { DeviceCell } from "../shared/list";
import { deviceDisplayLabel, deviceLabelWithHostname } from "../../lib/deviceDisplayLabel";
import { scanStatusLabel, scanTypeLabel } from "./securityLabels";
import { useScanHistory, type ScanRecord } from "./useScanHistory";
const NO_SCANS: ScanRecord[] = [];
export default function SecurityScanManager() {
  const { t } = useTranslation("security");
  const [selectionMode, setSelectionMode] = useState<"single" | "multi">(
    "multi",
  );
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [deviceSearch, setDeviceSearch] = useState("");
  // Searched on the server; a chosen device stays in the options while the search changes.
  const deviceOptions = useDeviceOptions({ search: deviceSearch, includeIds: selectedIds });
  const [scanType, setScanType] = useState<"quick" | "full" | "custom">(
    "quick",
  );
  const [customPath, setCustomPath] = useState("");
  const history = useScanHistory();
  const scans = history.scans ?? NO_SCANS;
  const [runningScan, setRunningScan] = useState(false);
  const [scanProgress, setScanProgress] = useState<{
    completed: number;
    failed: number;
    total: number;
    items: Map<string, "running" | "success" | "failed">;
    names: Map<string, string>;
  }>({ completed: 0, failed: 0, total: 0, items: new Map(), names: new Map() });
  // Why scans could not be started; a failed read is said in its own place.
  const [error, setError] = useState<string>();
  const activeScans = useMemo(
    () =>
      scans
        .filter((scan) => scan.status === "queued" || scan.status === "running")
        .slice(0, 10),
    [scans],
  );
  const scanHistory = useMemo(
    () =>
      scans
        .filter(
          (scan) =>
            scan.status === "completed" ||
            scan.status === "failed" ||
            scan.status === "timed_out" ||
            scan.status === "cancelled" ||
            scan.status === "expired",
        )
        .slice(0, 25),
    [scans],
  );
  const handleSelectMode = (mode: "single" | "multi") => {
    setSelectionMode(mode);
    if (mode === "single") setSelectedIds((ids) => ids.slice(0, 1));
  };
  // A chosen device can leave the list, and then it cannot be unticked. Until the list is
  // read it is not known which ones did: the choice stays whole, and no scan starts.
  const optionsKnown = !["loading", "stale", "error"].includes(deviceOptions.state);
  const optionIds = new Set(deviceOptions.options.map((device) => device.id));
  const chosenIds = optionsKnown ? selectedIds.filter((id) => optionIds.has(id)) : selectedIds;
  const startScan = async () => {
    if (!optionsKnown || chosenIds.length === 0) return;
    const deviceIds = chosenIds;
    const names = new Map(
      deviceOptions.options.map((device) => [device.id, deviceDisplayLabel(device.displayName, device.hostname)]),
    );
    setRunningScan(true);
    setError(undefined);
    const total = deviceIds.length;
    const itemMap = new Map<string, "running" | "success" | "failed">();
    deviceIds.forEach((id) => itemMap.set(id, "running"));
    setScanProgress({
      completed: 0,
      failed: 0,
      total,
      items: new Map(itemMap),
      names,
    });
    let completedCount = 0;
    let failedCount = 0;
    try {
      const body = {
        scanType,
        ...(scanType === "custom" && customPath.trim()
          ? { paths: [customPath.trim()] }
          : {}),
      };
      // Aggregate handler with inline per-device feedback (the progress list
      // below shows each device's outcome): each request still goes through
      // runAction so a failure isn't silently swallowed, but the summary
      // banner (allScanRequestsFailed / someScanRequestsFailed) and the
      // per-device ProgressItemList remain the primary feedback surface — a
      // single aggregate success toast fires once rather than once per device.
      await Promise.all(
        deviceIds.map(async (deviceId) => {
          try {
            await runAction({
              request: () =>
                fetchWithAuth(`/security/scan/${deviceId}`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(body),
                }),
              errorFallback: t("securitySecurityScanManager.scanRequestFailed"),
            });
            completedCount++;
            itemMap.set(deviceId, "success");
          } catch {
            failedCount++;
            itemMap.set(deviceId, "failed");
          }
          setScanProgress({
            completed: completedCount,
            failed: failedCount,
            total,
            items: new Map(itemMap),
            names,
          });
        }),
      );
      if (completedCount > 0) {
        showToast({
          message: t("securitySecurityScanManager.scansQueuedCount", {
            count: completedCount,
          }),
          type: "success",
        });
      }
      if (failedCount > 0 && completedCount === 0) {
        setError(
          t("securitySecurityScanManager.allScanRequestsFailed", {
            count: failedCount,
          }),
        );
      } else if (failedCount > 0) {
        setError(
          t("securitySecurityScanManager.someScanRequestsFailed", {
            failed: failedCount,
            total,
          }),
        );
      }
      history.reload();
    } catch (err) {
      setError(friendlyFetchError(err));
    } finally {
      setRunningScan(false);
    }
  };
  // A finished scan's pill must never read "Clean" next to a non-zero threat
  // count, and a deadline hit (`timed_out`) still carries real detections (#9659).
  const scanOutcome = (scan: ScanRecord) => {
    const found = scan.threatsFound > 0 ? scan.threatsFound : 0;
    if (scan.status === "timed_out") {
      return {
        kind: "timed_out",
        icon: AlertTriangle,
        className: "bg-amber-500/10 text-amber-700",
        label:
          found > 0
            ? t("securitySecurityScanManager.scanTimedOutWithCount", { count: found })
            : t("securitySecurityScanManager.scanTimedOut"),
      };
    }
    // Sweep outcomes (#6263 W05): a cancelled or expired scan never finished,
    // so it carries no verdict either way.
    if (scan.status === "cancelled" || scan.status === "expired") {
      return {
        kind: scan.status,
        icon: scan.status === "cancelled" ? XCircle : Timer,
        className: "bg-muted text-muted-foreground",
        label: t(
          /* i18n-dynamic */ `securitySecurityScanManager.scanStatus.${scan.status}`,
        ),
      };
    }
    if (scan.status === "failed") {
      return {
        kind: "failed",
        icon: XCircle,
        className: "bg-red-500/10 text-red-700",
        label: t("securitySecurityScanManager.failed"),
      };
    }
    if (found > 0) {
      return {
        kind: "threats_found",
        icon: AlertTriangle,
        className: "bg-red-500/10 text-red-700",
        label: t("securitySecurityScanManager.scanThreatsFound", { count: found }),
      };
    }
    return {
      kind: "clean",
      icon: CheckCircle2,
      className: "bg-emerald-500/10 text-emerald-700",
      label: t("securitySecurityScanManager.scanClean"),
    };
  };
  const formatDuration = (durationSeconds: number | null) => {
    if (!durationSeconds || durationSeconds <= 0) return <MissingValue reason="notReported" />;
    if (durationSeconds < 60) return `${durationSeconds}s`;
    const minutes = Math.floor(durationSeconds / 60);
    const seconds = durationSeconds % 60;
    return `${minutes}m ${seconds}s`;
  };
  const managerHeader = (
    <div className="flex flex-col gap-2">
      <h2 className="text-lg font-semibold">
        {t("securitySecurityScanManager.securityScanManager")}
      </h2>
      <p className="text-sm text-muted-foreground">
        {t("securitySecurityScanManager.startScansWatchProgressAndReviewScan")}
      </p>
    </div>
  );
  // A 403 is terminal: without the history there is nothing to watch here, and an
  // empty table would imply that the fleet was never scanned (#2472).
  if (history.error?.kind === "forbidden") {
    return (
      <div className="space-y-6">
        {managerHeader}
        <AccessDenied testId="security-scan-manager-denied" />
      </div>
    );
  }
  const moreDevices = deviceOptions.page?.hasMore ? deviceOptions.page.total : null;
  return (
    <div className="space-y-6">
      {managerHeader}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1">
            <h3 className="text-base font-semibold">
              {t("securitySecurityScanManager.startAScan")}
            </h3>
            <p className="text-sm text-muted-foreground">
              {t("securitySecurityScanManager.devicesSelected", {
                count: chosenIds.length,
              })}
            </p>
          </div>
          <div className="inline-flex rounded-md border bg-muted/30 p-1 text-sm">
            <button
              type="button"
              onClick={() => handleSelectMode("single")}
              className={`rounded-md px-3 py-1 ${selectionMode === "single" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
            >
              {t("securitySecurityScanManager.singleSelect")}
            </button>
            <button
              type="button"
              onClick={() => handleSelectMode("multi")}
              className={`rounded-md px-3 py-1 ${selectionMode === "multi" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
            >
              {t("securitySecurityScanManager.multiSelect")}
            </button>
          </div>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-3">
          <div className="rounded-md border bg-muted/20 p-4">
            <p className="text-xs uppercase text-muted-foreground">
              {t("securitySecurityScanManager.devices")}
            </p>
            <DeviceOptionPicker
              className="mt-3"
              result={deviceOptions}
              selectedIds={selectedIds}
              onSelectedIdsChange={setSelectedIds}
              search={deviceSearch}
              onSearchChange={setDeviceSearch}
              selectionMode={selectionMode === "single" ? "single" : "multiple"}
              disabled={runningScan}
            />
            {moreDevices !== null && deviceOptions.state === "ready" && (
              <p className="mt-2 text-xs text-muted-foreground" data-testid="scan-devices-more">
                {t("securitySecurityScanManager.devicesShown", {
                  shown: deviceOptions.options.length,
                  total: moreDevices,
                })}
              </p>
            )}
          </div>

          <div className="rounded-md border bg-muted/20 p-4 lg:col-span-2">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="text-xs uppercase text-muted-foreground">
                  {t("securitySecurityScanManager.scanType")}
                </label>
                <select
                  value={scanType}
                  onChange={(event) =>
                    setScanType(
                      event.target.value as "quick" | "full" | "custom",
                    )
                  }
                  className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                >
                  <option value="quick">
                    {t("securitySecurityScanManager.quickScan")}
                  </option>
                  <option value="full">
                    {t("securitySecurityScanManager.fullScan")}
                  </option>
                  <option value="custom">
                    {t("securitySecurityScanManager.customScan")}
                  </option>
                </select>
              </div>
              {scanType === "custom" && (
                <div>
                  <label className="text-xs uppercase text-muted-foreground">
                    {t("securitySecurityScanManager.customPath")}
                  </label>
                  <input
                    type="text"
                    value={customPath}
                    onChange={(event) => setCustomPath(event.target.value)}
                    placeholder={t("securitySecurityScanManager.cData")}
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                </div>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={startScan}
                disabled={!optionsKnown || chosenIds.length === 0 || runningScan}
                className="inline-flex items-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
              >
                {runningScan ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Play className="h-4 w-4" />
                )}
                {t("securitySecurityScanManager.startScan")}
              </button>
              <div className="text-sm text-muted-foreground">
                {t(
                  "securitySecurityScanManager.scansAreQueuedImmediatelyOnSelectedDevices",
                )}
              </div>
            </div>

            {/* Scan submission progress */}
            {runningScan && scanProgress.total > 1 && (
              <div className="mt-4 rounded-md border bg-background p-4 space-y-3">
                <ProgressBar
                  current={scanProgress.completed + scanProgress.failed}
                  total={scanProgress.total}
                  label={t("securitySecurityScanManager.submittingScans", { count: scanProgress.total })}
                  variant={scanProgress.failed > 0 ? "warning" : "default"}
                />
                <ProgressItemList
                  items={Array.from(scanProgress.items.entries()).map(
                    ([deviceId, status]): ProgressItem => {
                      return {
                        id: deviceId,
                        label: scanProgress.names.get(deviceId) ?? deviceId,
                        status:
                          status === "running"
                            ? "running"
                            : status === "success"
                              ? "success"
                              : "failed",
                      };
                    },
                  )}
                  maxVisible={6}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      <StateRegion label={t("securitySecurityScanManager.scanHistory")} className="space-y-6">
      {history.scans !== null && history.error && (
        <ReadFailed
          variant="warning"
          message={t("common:stateParts.error.refreshFailed")}
          onRetry={history.reload}
          retrying={history.loading}
          testId="security-scan-history-stale"
          retryTestId="security-scan-history-stale-retry"
        />
      )}
      {history.scans === null && history.error ? (
        <LoadErrorState
          error={history.error}
          onRetry={history.reload}
          title={t("securitySecurityScanManager.scanHistoryUnavailable")}
          size="sm"
          testId="security-scan-history-error"
        />
      ) : history.scans === null ? (
        <LoadingState layout="rows" columns={5} label={t("securitySecurityScanManager.scanHistory")} testId="security-scan-history-loading" />
      ) : (
        <>
      {/* The tables below hold only the devices we COULD read, which looks
          complete and silently isn't: said whatever the number of rows (#2472). */}
      {history.failed > 0 && history.refused && (
        <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-foreground dark:text-warning" data-testid="scan-history-partial-failure">
          {t("securitySecurityScanManager.scanHistoryPartiallyUnavailable", { failed: history.failed, total: history.total })}{" "}
          {t('common:shared.accessDenied.message')}
        </p>
      )}
      {history.failed > 0 && !history.refused && (
        <ReadFailed
          variant="warning"
          message={t("securitySecurityScanManager.scanHistoryPartiallyUnavailable", {
            failed: history.failed,
            total: history.total,
          })}
          onRetry={history.retryFailed}
          testId="scan-history-partial-failure"
          retryTestId="scan-history-partial-retry"
        />
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold">
              {t("securitySecurityScanManager.activeScans")}
            </h3>
            <Activity className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="mt-4 space-y-4">
            {activeScans.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {/* "No active scans" is only true if we actually read them. */}
                {history.failed > 0
                  ? t("securitySecurityScanManager.scanHistoryUnavailable")
                  : t("securitySecurityScanManager.noActiveScans")}
              </p>
            ) : (
              activeScans.map((scan) => (
                <div
                  key={scan.id}
                  className="rounded-md border bg-muted/30 p-4"
                >
                  <div className="flex items-center justify-between text-sm font-medium">
                    <span>{deviceLabelWithHostname(scan.deviceDisplayName, scan.deviceName)}</span>
                    <span>{scanTypeLabel(scan.scanType, t)}</span>
                  </div>
                  {scan.startedAt && !scan.waitingForDevice && (
                    <div className="mt-2 text-xs text-muted-foreground">
                      {t("securitySecurityScanManager.started", {
                        time: formatDateTime(scan.startedAt),
                      })}
                    </div>
                  )}
                  <div className="mt-2 text-xs text-muted-foreground" data-testid={`scan-active-status-${scan.id}`}>
                    {t("securitySecurityScanManager.status", {
                      status: scanStatusLabel(scan.waitingForDevice ? "waiting_for_device" : scan.status, t),
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold">
              {t("securitySecurityScanManager.scanHistory")}
            </h3>
            <HardDrive className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="mt-4 overflow-x-auto rounded-md border">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">
                    {t("securitySecurityScanManager.device")}
                  </th>
                  <th className="px-4 py-3">
                    {t("securitySecurityScanManager.type")}
                  </th>
                  <th className="px-4 py-3">
                    {t("securitySecurityScanManager.status2")}
                  </th>
                  <th className="px-4 py-3">
                    {t("securitySecurityScanManager.startedColumn")}
                  </th>
                  <th className="px-4 py-3">
                    {t("securitySecurityScanManager.duration")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {scanHistory.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-4 py-6 text-center text-sm text-muted-foreground"
                    >
                      {/* Empty vs unreadable are different facts — say which. */}
                      {history.failed > 0
                        ? t("securitySecurityScanManager.scanHistoryUnavailable")
                        : t("securitySecurityScanManager.noScanHistoryYet")}
                    </td>
                  </tr>
                ) : (
                  scanHistory.map((scan) => (
                    <tr key={scan.id} className="text-sm">
                      <td className="px-4 py-3 font-medium">
                        <DeviceCell
                          device={{ id: scan.deviceId, name: deviceDisplayLabel(scan.deviceDisplayName, scan.deviceName), hostname: scan.deviceName }}
                          showOrg={false}
                        />
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {scanTypeLabel(scan.scanType, t)}
                      </td>
                      <td className="px-4 py-3">
                        {(() => {
                          const outcome = scanOutcome(scan);
                          const Icon = outcome.icon;
                          return (
                            <span data-testid={`scan-history-status-${scan.status}`}>
                              <span
                                data-testid="scan-history-outcome"
                                data-outcome={outcome.kind}
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs font-semibold ${outcome.className}`}
                              >
                                <Icon className="h-3 w-3" />
                                {outcome.label}
                              </span>
                            </span>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatDateTime(scan.startedAt, { fallback: "" }) || <MissingValue reason="notReported" />}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatDuration(scan.durationSeconds)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
            <Timer className="h-4 w-4" />
            {t(
              "securitySecurityScanManager.historyShowsTheLatestCompletedAndFailed",
            )}
          </div>
        </div>
      </div>
        </>
      )}
      </StateRegion>
    </div>
  );
}
