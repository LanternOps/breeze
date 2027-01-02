import { useTranslation } from "react-i18next";
import type { DeviceOption } from "@breeze/shared";
import "@/lib/i18n";
import { useEffect, useId, useRef, useState } from "react";
import { Loader2, Play, RefreshCw } from "lucide-react";
import { fetchWithAuth } from "@/stores/auth";
import { friendlyFetchError } from "@/lib/utils";
import { usePermissions } from "@/lib/permissions";
import { extractApiError } from "@/lib/apiError";
import { ActionError, runAction } from "@/lib/runAction";
import { useHashState } from "@/lib/useHashState";
import { showToast } from "../shared/Toast";
import { useDeviceOptions } from "../../hooks/useDeviceOptions";
import { DeviceOptionPicker } from "../filters/DeviceOptionPicker";
import AccessDenied from "../shared/AccessDenied";
import ProgressBar, {
  ProgressItemList,
  type ProgressItem,
} from "../shared/ProgressBar";
import { deviceLabelWithHostname } from "../../lib/deviceDisplayLabel";
import { deviceOrgName, useDeviceOrgNamer } from "../filters/deviceOrganization";
import FleetScans from "./FleetScans";
import { parseScansHash, type ScansView } from "./scansHash";
import { allScansHash, parseFailedOf, useFleetScans, type ChangeScansView } from "./useFleetScans";
const NO_FILTERS: ScansView = {};
interface SecurityScanManagerProps {
  /** Filters and pages of the scans, when the address keeps them. */
  view?: ScansView;
  onViewChange?: ChangeScansView;
}
export default function SecurityScanManager({ view: keptView, onViewChange }: SecurityScanManagerProps = {}) {
  const { t } = useTranslation("security");
  // What POST /security/scan/:deviceId asks for.
  const canScan = usePermissions().can("devices", "execute");
  const [selectionMode, setSelectionMode] = useState<"single" | "multi">(
    "multi",
  );
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [deviceSearch, setDeviceSearch] = useState("");
  // Searched on the server; a chosen device stays in the options while the search changes.
  const deviceOptions = useDeviceOptions({ search: deviceSearch, includeIds: selectedIds, enabled: canScan });
  const [scanType, setScanType] = useState<"quick" | "full" | "custom">(
    "quick",
  );
  const [customPath, setCustomPath] = useState("");
  const [pathMissing, setPathMissing] = useState(false);
  const pathRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const [ownView, setOwnView] = useState<ScansView>(NO_FILTERS);
  const view = keptView ?? (onViewChange ? NO_FILTERS : ownView);
  const setView = onViewChange ?? setOwnView;
  // Undefined until the address is read, so that no other scans are asked for first.
  const [failedOf] = useHashState<string | null | undefined>(undefined, parseFailedOf);
  const scans = useFleetScans(view, setView, failedOf);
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
  const handleSelectMode = (mode: "single" | "multi") => {
    setSelectionMode(mode);
    if (mode === "single") setSelectedIds((ids) => ids.slice(0, 1));
  };
  // A chosen device can leave the list, and then it cannot be unticked. Until the list is
  // read it is not known which ones did: the choice stays whole, and no scan starts.
  const optionsKnown = !["loading", "stale", "error"].includes(deviceOptions.state);
  const optionIds = new Set(deviceOptions.options.map((device) => device.id));
  const orgName = useDeviceOrgNamer(deviceOptions.options);
  // A name alone does not tell which device it is where several customers have one of it.
  const deviceLabel = (device: DeviceOption) => deviceLabelWithHostname(device.displayName, device.hostname, "", deviceOrgName(device, orgName));
  const chosenIds = optionsKnown ? selectedIds.filter((id) => optionIds.has(id)) : selectedIds;
  const onlyDevice = chosenIds.length === 1 ? deviceOptions.options.find((device) => device.id === chosenIds[0]) : undefined;
  const showAllScans = () => { window.location.hash = allScansHash(window.location.hash); };
  const startScan = async () => {
    if (runningScan || !optionsKnown || chosenIds.length === 0) return;
    if (scanType === "custom" && customPath.trim() === "") {
      setPathMissing(true);
      pathRef.current?.focus();
      return;
    }
    const startedIn = failedOf;
    const deviceIds = chosenIds;
    const names = new Map(
      deviceOptions.options.map((device) => [device.id, deviceLabel(device)]),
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
    const reasons = new Set<string>();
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
              // Told once, under the button. A refusal keeps its own: a device that is not trusted is explained there.
              suppressErrorToast: (status) => status !== 403,
            });
            completedCount++;
            itemMap.set(deviceId, "success");
          } catch (err) {
            // The body holds what the server said: nothing without an answer.
            if (err instanceof ActionError && err.status !== 403 && extractApiError(err.body, "")) reasons.add(err.message);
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
        // The new scans are not among the failed ones of a sweep. Whoever has gone elsewhere meanwhile stays there.
        const { hash } = window.location;
        if (startedIn && parseFailedOf(hash) === startedIn && parseScansHash(hash).tab === "scans") showAllScans();
      }
      if (failedCount > 0 && completedCount === 0) {
        setError(
          [t("securitySecurityScanManager.allScanRequestsFailed", {
            count: failedCount,
          }), ...reasons].join("\n"),
        );
      } else if (failedCount > 0) {
        setError(
          [t("securitySecurityScanManager.someScanRequestsFailed", {
            failed: failedCount,
            total,
          }), ...reasons].join("\n"),
        );
      }
      scans.reload();
    } catch (err) {
      setError(friendlyFetchError(err));
    } finally {
      setRunningScan(false);
    }
  };
  // Only what was asked for shows its work: the lists also read themselves again, every few seconds.
  const [refreshing, setRefreshing] = useState(false);
  const reading = scans.active.read.loading || scans.history.read.loading;
  useEffect(() => {
    if (!reading) setRefreshing(false);
  }, [reading]);
  const managerHeader = (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-2">
        <h2 className="text-lg font-semibold">
          {t("securitySecurityScanManager.securityScanManager")}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t("securitySecurityScanManager.startScansWatchProgressAndReviewScan")}
        </p>
      </div>
      {!scans.denied && (
        <button
          type="button"
          data-testid="scan-refresh"
          // Not `disabled`: the button keeps its focus.
          aria-disabled={refreshing || undefined}
          aria-busy={refreshing || undefined}
          onClick={() => {
            if (refreshing) return;
            setRefreshing(true);
            scans.reload();
          }}
          className="inline-flex h-9 shrink-0 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted aria-disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
          {t("securitySecurityPageHeader.refresh")}
        </button>
      )}
    </div>
  );
  // A 403 is terminal: without the scans there is nothing to watch here, and an
  // empty table would imply that the fleet was never scanned (#2472).
  if (scans.denied) {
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

      {canScan && (
        <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="scan-start">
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
              {onlyDevice && (
                <p className="wrap-anywhere text-sm font-medium" data-testid="scan-chosen-device">{deviceLabel(onlyDevice)}</p>
              )}
            </div>
            <div
              role="group"
              aria-label={t("securitySecurityScanManager.selectionMode")}
              className="inline-flex rounded-md border bg-muted/30 p-1 text-sm"
            >
              <button
                type="button"
                onClick={() => handleSelectMode("single")}
                aria-pressed={selectionMode === "single"}
                className={`rounded-md px-3 py-1 ${selectionMode === "single" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
              >
                {t("securitySecurityScanManager.singleSelect")}
              </button>
              <button
                type="button"
                onClick={() => handleSelectMode("multi")}
                aria-pressed={selectionMode === "multi"}
                className={`rounded-md px-3 py-1 ${selectionMode === "multi" ? "bg-background shadow-xs" : "text-muted-foreground"}`}
              >
                {t("securitySecurityScanManager.multiSelect")}
              </button>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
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
                  <label htmlFor={`${formId}-type`} className="text-xs uppercase text-muted-foreground">
                    {t("securitySecurityScanManager.scanType")}
                  </label>
                  <select
                    id={`${formId}-type`}
                    value={scanType}
                    onChange={(event) => {
                      setScanType(
                        event.target.value as "quick" | "full" | "custom",
                      );
                      setPathMissing(false);
                    }}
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
                    <label htmlFor={`${formId}-path`} className="text-xs uppercase text-muted-foreground">
                      {t("securitySecurityScanManager.customPath")}
                    </label>
                    <input
                      ref={pathRef}
                      id={`${formId}-path`}
                      type="text"
                      value={customPath}
                      aria-invalid={pathMissing || undefined}
                      aria-describedby={pathMissing ? `${formId}-path-error` : undefined}
                      onChange={(event) => {
                        setCustomPath(event.target.value);
                        setPathMissing(false);
                      }}
                      placeholder={t("securitySecurityScanManager.cData")}
                      className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring aria-invalid:border-destructive"
                    />
                    {pathMissing && (
                      <p id={`${formId}-path-error`} role="alert" className="mt-1 text-sm text-destructive-ink">
                        {t("securitySecurityScanManager.pathNeeded")}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={startScan}
                  disabled={!runningScan && (!optionsKnown || chosenIds.length === 0)}
                  // Not `disabled`: the button keeps its focus while the requests are sent.
                  aria-disabled={runningScan || undefined}
                  aria-busy={runningScan || undefined}
                  className="inline-flex items-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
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

              {/* Always there, so that an error that appears in it is read out. */}
              <div role="alert" data-testid="scan-start-error">
                {error && (
                  <div className="mt-4 whitespace-pre-line break-words rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                    {error}
                  </div>
                )}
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
      )}

      <FleetScans
        view={view}
        onViewChange={setView}
        scans={scans}
        failedOfSweep={Boolean(failedOf)}
        onShowAll={showAllScans}
      />
    </div>
  );
}
