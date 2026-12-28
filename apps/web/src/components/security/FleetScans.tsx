import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { Activity, HardDrive, Loader2, XCircle } from "lucide-react";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { formatNumber } from "@/lib/i18n/format";
import { usePermissions } from "@/lib/permissions";
import { handleActionError, runAction } from "@/lib/runAction";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
import { cn } from "@/lib/utils";
import { fetchWithAuth } from "@/stores/auth";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { FilterSelect } from "../shared/FilterSelect";
import { DeviceCell, ListPager } from "../shared/list";
import ReadFailed from "../shared/ReadFailed";
import { CardField, DataCard, ResponsiveTable } from "../shared/ResponsiveTable";
import { LoadErrorState, LoadingState, MissingValue, StateRegion } from "../shared/states";
import ScanDeviceFilter from "./ScanDeviceFilter";
import ScanOutcome from "./ScanOutcome";
import { scanStatusLabel, scanTypeLabel } from "./securityLabels";
import { encodeScansHash, type ScansView } from "./scansHash";
import { SCANS_PAGE_SIZE, type FleetScansRead, type ScanRecord, type ScansPage } from "./useFleetScans";

const PAGE_SIZES = [SCANS_PAGE_SIZE] as const;
const SWEEPS_HREF = `/security/scans${encodeScansHash({ tab: "sweeps", group: null })}`;

/** A scan of the list; the endpoint also says which sweep it belongs to. */
type ListedScan = ScanRecord & { sweepId?: string | null };

/** The device has not started it: it waits for its turn, or for the device to fetch it. */
const isWaiting = (scan: ScanRecord) => scan.status === "queued" || scan.waitingForDevice === true;

function ScanDevice({ scan }: { scan: ScanRecord }) {
  return (
    <DeviceCell
      device={{
        id: scan.deviceId,
        name: deviceDisplayLabel(scan.deviceDisplayName, scan.deviceName),
        hostname: scan.deviceName,
        orgId: scan.orgId,
        orgName: scan.orgName,
      }}
    />
  );
}

interface ScansSectionProps {
  title: string;
  icon: ReactNode;
  scans: ScansPage;
  /** The test ids: `security-scan-<name>-error` and so on, `scan-<name>-pager`. */
  name: "active" | "history";
  errorTitle: string;
  empty: string;
  children: (rows: ScanRecord[]) => ReactNode;
  className?: string;
}

/** One of the two lists: its states, its rows and its pages. */
function ScansSection({ title, icon, scans, name, errorTitle, empty, children, className }: ScansSectionProps) {
  const { t } = useTranslation("security");
  const { read, total } = scans;
  return (
    <div data-testid={`scan-${name}-list`} className={cn("min-w-0 rounded-lg border bg-card p-4 shadow-xs sm:p-6", className)}>
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          {title}
          {total !== null && total > 0 && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums" data-testid={`scan-${name}-total`}>
              {formatNumber(total)}
            </span>
          )}
        </h3>
        {icon}
      </div>
      <StateRegion label={title} className="mt-4 space-y-4">
        {read.data !== null && read.error && (
          <ReadFailed
            variant="warning"
            message={t("common:stateParts.error.refreshFailed")}
            onRetry={read.reload}
            retrying={read.loading}
            testId={`security-scan-${name}-stale`}
            retryTestId={`security-scan-${name}-stale-retry`}
          />
        )}
        {read.data !== null ? (
          <div className={cn(scans.turning && "opacity-60")} aria-busy={scans.turning || undefined}>
            {read.data.rows.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : children(read.data.rows)}
          </div>
        ) : read.error ? (
          <LoadErrorState error={read.error} onRetry={read.reload} title={errorTitle} size="sm" testId={`security-scan-${name}-error`} />
        ) : (
          <LoadingState layout="rows" columns={name === "active" ? 1 : 5} label={title} testId={`security-scan-${name}-loading`} />
        )}
        {total !== null && total > 0 && (name === "history" || total > SCANS_PAGE_SIZE) && (
          <ListPager
            page={scans.page}
            pageSize={SCANS_PAGE_SIZE}
            total={total}
            pageRowCount={read.data?.rows.length ?? 0}
            onPageChange={scans.goToPage}
            onPageSizeChange={() => {}}
            pageSizes={PAGE_SIZES}
            busy={scans.turning}
            testId={`scan-${name}-pager`}
          />
        )}
      </StateRegion>
    </div>
  );
}

function formatDuration(durationSeconds: number | null) {
  if (!durationSeconds || durationSeconds <= 0) return <MissingValue reason="notReported" />;
  if (durationSeconds < 60) return `${durationSeconds}s`;
  return `${Math.floor(durationSeconds / 60)}m ${durationSeconds % 60}s`;
}

interface FleetScansProps {
  view: ScansView;
  onViewChange: (view: ScansView) => void;
  scans: FleetScansRead;
}

/** The running scans and the history of all devices the user may see, with their filters. */
export default function FleetScans({ view, onViewChange, scans }: FleetScansProps) {
  const { t } = useTranslation(["security", "devices"]);
  // What POST /security/scans/:scanId/cancel asks for.
  const canCancel = usePermissions().can("devices", "execute");
  // The scan the question was opened for, whatever the list shows meanwhile.
  const [asked, setAsked] = useState<ScanRecord | null>(null);
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  const cancelScan = async ({ id }: ScanRecord) => {
    setCancelling((ids) => new Set(ids).add(id));
    try {
      await runAction({
        request: () => fetchWithAuth(`/security/scans/${id}/cancel`, { method: "POST" }),
        errorFallback: t("devices:deviceSecurityTab.cancelScanFailed"),
        successMessage: t("devices:deviceSecurityTab.scanCancelled"),
        friendly: (code) =>
          code === "SCAN_RUNNING" ? t("devices:deviceSecurityTab.scanAlreadyRunning")
            : code === "SCAN_FINISHED" ? t("securitySecurityScanManager.scanAlreadyEnded")
              : code === "SWEEP_SCAN" ? t("securitySecurityScanManager.scanOfSweep")
                : undefined,
      });
    } catch (err) {
      handleActionError(err, t("devices:deviceSecurityTab.cancelScanFailed"));
    } finally {
      setCancelling((ids) => new Set([...ids].filter((other) => other !== id)));
      scans.reload();
    }
  };
  const renderCancel = (scan: ListedScan) => {
    if (!isWaiting(scan)) return null;
    // The server cancels it only together with its sweep.
    if (scan.sweepId) {
      return (
        <a href={SWEEPS_HREF} onClick={(event) => claimSamePageHashClick(event)} className="mt-2 inline-block text-xs font-medium text-primary hover:underline">
          {t("securitySecurityScanManager.partOfSweep")}
        </a>
      );
    }
    if (!canCancel) return null;
    const busy = cancelling.has(scan.id);
    return (
      <button
        type="button"
        data-testid={`scan-cancel-${scan.id}`}
        // Not `disabled`: the question returns the focus here.
        aria-disabled={busy}
        onClick={() => { if (!busy) setAsked(scan); }}
        className="mt-2 inline-flex items-center gap-1 rounded-md border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60 pointer-coarse:min-h-11"
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <XCircle className="h-3.5 w-3.5" aria-hidden="true" />}
        {t("devices:deviceSecurityTab.cancelScan")}
      </button>
    );
  };
  // Another filter is another list, from its first page.
  const filter = (change: Pick<ScansView, "state" | "device">) =>
    onViewChange({ state: view.state, device: view.device, ...change });
  const started = (scan: ScanRecord) =>
    formatDateTime(scan.startedAt, { fallback: "" }) || <MissingValue reason="notReported" />;
  const asOf = view.page && view.page > 1 ? (view.asOf ?? scans.history.read.data?.asOf) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start">
        <FilterSelect
          label={t("securitySecurityScanManager.filterState")}
          value={view.state ?? "all"}
          onChange={(event) => filter({ state: event.target.value === "all" ? undefined : (event.target.value as ScansView["state"]) })}
          data-testid="scan-filter-state"
          className="w-full sm:w-48"
        >
          <option value="all">{t("securitySecurityScanManager.stateAll")}</option>
          <option value="active">{t("securitySecurityScanManager.stateActive")}</option>
          <option value="ended">{t("securitySecurityScanManager.stateEnded")}</option>
        </FilterSelect>
        <ScanDeviceFilter deviceId={view.device} onChange={(device) => filter({ device })} />
      </div>

      <div className={cn("grid gap-6", !view.state && "xl:grid-cols-3")}>
        {view.state !== "ended" && (
          <ScansSection
            title={t("securitySecurityScanManager.activeScans")}
            icon={<Activity className="h-5 w-5 text-muted-foreground" />}
            scans={scans.active}
            name="active"
            errorTitle={t("securitySecurityScanManager.activeScansUnavailable")}
            empty={view.device ? t("securitySecurityScanManager.noActiveScansOnDevice") : t("securitySecurityScanManager.noActiveScans")}
          >
            {(rows) => (
              <ul className="space-y-3">
                {rows.map((scan) => (
                  <li key={scan.id} className="rounded-md border bg-muted/30 p-4">
                    <div className="flex items-start justify-between gap-3 text-sm font-medium">
                      <ScanDevice scan={scan} />
                      <span className="shrink-0">{scanTypeLabel(scan.scanType, t)}</span>
                    </div>
                    {scan.startedAt && !scan.waitingForDevice && (
                      <div className="mt-2 text-xs text-muted-foreground">
                        {t("securitySecurityScanManager.started", { time: formatDateTime(scan.startedAt) })}
                      </div>
                    )}
                    <div className="mt-2 text-xs text-muted-foreground" data-testid={`scan-active-status-${scan.id}`}>
                      {t("securitySecurityScanManager.status", {
                        status: scanStatusLabel(scan.waitingForDevice ? "waiting_for_device" : scan.status, t),
                      })}
                    </div>
                    {renderCancel(scan)}
                  </li>
                ))}
              </ul>
            )}
          </ScansSection>
        )}

        {view.state !== "active" && (
          <ScansSection
            title={t("securitySecurityScanManager.scanHistory")}
            icon={<HardDrive className="h-5 w-5 text-muted-foreground" />}
            scans={scans.history}
            name="history"
            errorTitle={t("securitySecurityScanManager.scanHistoryUnavailable")}
            empty={view.device ? t("securitySecurityScanManager.noScanHistoryOnDevice") : t("securitySecurityScanManager.noScanHistoryYet")}
            className={cn(!view.state && "xl:col-span-2")}
          >
            {(rows) => (
              <div className="space-y-3">
                {asOf && (
                  <p className="text-xs text-muted-foreground" data-testid="scan-history-as-of">
                    {t("securitySecurityScanManager.historyAsOf", { time: formatDateTime(asOf) })}
                  </p>
                )}
                <ResponsiveTable
                  table={
                    <table className="min-w-full divide-y" data-testid="scan-history-table">
                      <thead className="bg-muted/40">
                        <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <th className="px-4 py-3">{t("securitySecurityScanManager.device")}</th>
                          <th className="px-4 py-3">{t("securitySecurityScanManager.type")}</th>
                          <th className="px-4 py-3">{t("securitySecurityScanManager.status2")}</th>
                          <th className="px-4 py-3">{t("securitySecurityScanManager.startedColumn")}</th>
                          <th className="px-4 py-3">{t("securitySecurityScanManager.duration")}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {rows.map((scan) => (
                          <tr key={scan.id} className="text-sm">
                            <td className="max-w-72 px-4 py-3 font-medium"><ScanDevice scan={scan} /></td>
                            <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{scanTypeLabel(scan.scanType, t)}</td>
                            <td className="px-4 py-3"><ScanOutcome scan={scan} /></td>
                            <td className="px-4 py-3 text-muted-foreground">{started(scan)}</td>
                            <td className="px-4 py-3 text-muted-foreground">{formatDuration(scan.durationSeconds)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  }
                  cards={rows.map((scan) => (
                    <DataCard key={scan.id} className="space-y-2">
                      <ScanDevice scan={scan} />
                      <CardField label={t("securitySecurityScanManager.type")}>{scanTypeLabel(scan.scanType, t)}</CardField>
                      <CardField label={t("securitySecurityScanManager.status2")}><ScanOutcome scan={scan} /></CardField>
                      <CardField label={t("securitySecurityScanManager.startedColumn")}>{started(scan)}</CardField>
                      <CardField label={t("securitySecurityScanManager.duration")}>{formatDuration(scan.durationSeconds)}</CardField>
                    </DataCard>
                  ))}
                />
              </div>
            )}
          </ScansSection>
        )}
      </div>

      {asked && (
        <ConfirmDialog
          open
          onClose={() => setAsked(null)}
          onConfirm={() => {
            setAsked(null);
            void cancelScan(asked);
          }}
          title={t("securitySecurityScanManager.cancelTitle", { device: deviceDisplayLabel(asked.deviceDisplayName, asked.deviceName) })}
          message={t("securitySecurityScanManager.cancelMessage")}
          confirmLabel={t("devices:deviceSecurityTab.cancelScan")}
          cancelLabel={t("securitySecurityScanManager.keepScan")}
          variant="warning"
          confirmTestId="scan-cancel-confirm"
          dialogTestId="scan-cancel-dialog"
        />
      )}
    </div>
  );
}
