import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { Activity, HardDrive } from "lucide-react";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { formatNumber } from "@/lib/i18n/format";
import { cn } from "@/lib/utils";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { FilterSelect } from "../shared/FilterSelect";
import { DeviceCell, ListPager } from "../shared/list";
import ReadFailed from "../shared/ReadFailed";
import { CardField, DataCard, ResponsiveTable } from "../shared/ResponsiveTable";
import { LoadErrorState, LoadingState, MissingValue, StateRegion } from "../shared/states";
import ScanDeviceFilter from "./ScanDeviceFilter";
import ScanOutcome from "./ScanOutcome";
import { scanStatusLabel, scanTypeLabel } from "./securityLabels";
import type { ScansView } from "./scansHash";
import { SCANS_PAGE_SIZE, type FleetScansRead, type ScanRecord, type ScansPage } from "./useFleetScans";

const PAGE_SIZES = [SCANS_PAGE_SIZE] as const;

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
  const { t } = useTranslation("security");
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
    </div>
  );
}
