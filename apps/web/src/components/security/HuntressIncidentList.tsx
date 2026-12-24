import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw, Search } from "lucide-react";
import { navigateTo } from "@/lib/navigation";
import { cn, friendlyFetchError } from "../../lib/utils";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { errorKindOf, type LoadErrorKind } from "@/lib/httpError";
import AccessDenied from "../shared/AccessDenied";
import { fetchHuntressIncidents, type HuntressIncident } from "../../lib/edr";
import {
  promoteToIncident,
  huntressIncidentToIncident,
} from "../../lib/incidents";
import { handleActionError } from "../../lib/runAction";
import { formatDateTime } from "../../lib/dateTimeFormat";
import {
  ResponsiveTable,
  DataCard,
  CardField,
} from "../shared/ResponsiveTable";
import { DeviceCell, ListPager } from "../shared/list";
import { ErrorState, StateRegion } from "../shared/states";
import EdrListEmpty from "./EdrListEmpty";
import type { ListPageSize } from "@breeze/shared";
const PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];
const severityBadge: Record<string, string> = {
  low: "bg-blue-500/20 text-blue-700 border-blue-500/30",
  medium: "bg-yellow-500/20 text-yellow-800 border-yellow-500/40",
  high: "bg-orange-500/20 text-orange-700 border-orange-500/40",
  critical: "bg-red-500/20 text-red-700 border-red-500/40",
};
const statusBadge: Record<string, string> = {
  open: "bg-red-500/15 text-red-700 border-red-500/30",
  in_progress: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  resolved: "bg-emerald-500/20 text-emerald-700 border-emerald-500/40",
  dismissed: "bg-muted text-muted-foreground border-border",
};
function badgeClass(
  value: string | null | undefined,
  classes: Record<string, string>,
): string {
  return (
    classes[(value ?? "").toLowerCase()] ??
    "bg-muted text-muted-foreground border-border"
  );
}
function formatReported(value: string | null): string {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : formatDateTime(date);
}
export default function HuntressIncidentList() {
  const { t } = useTranslation("security");
  const [query, setQuery] = useState("");
  const [severityFilter, setSeverityFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [incidents, setIncidents] = useState<HuntressIncident[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<ListPageSize>(100);
  // What the server counted for these filters; null until it has answered.
  const [total, setTotal] = useState<number | null>(null);
  /** Another filter is another list: it starts at page 1, and its count is not known yet. */
  const changeFilter = (set: (value: string) => void, value: string) => {
    set(value);
    setPage(1);
    setTotal(null);
  };
  const [loading, setLoading] = useState(true);
  const [readPage, setReadPage] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const [errorKind, setErrorKind] = useState<LoadErrorKind>("none");
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const readSeq = useRef(0);
  const load = useCallback(async () => {
    // Only the newest read may write: an older answer can come later.
    const seq = ++readSeq.current;
    setLoading(true);
    setError(undefined);
    setErrorKind("none");
    try {
      const result = await fetchHuntressIncidents({
        limit: pageSize,
        offset: (page - 1) * pageSize,
        search: query.trim() || undefined,
        severity: severityFilter === "all" ? undefined : severityFilter,
        status: statusFilter === "all" ? undefined : statusFilter,
      });
      if (seq !== readSeq.current) return;
      setIncidents(result.rows);
      setTotal(result.total);
    } catch (err) {
      if (seq !== readSeq.current) return;
      const kind = errorKindOf(err);
      setErrorKind(kind);
      // 'denied' renders AccessDenied, which supplies its own copy.
      if (kind === "other") setError(friendlyFetchError(err));
      setIncidents([]);
    } finally {
      if (seq === readSeq.current) {
        setLoading(false);
        setReadPage(page);
      }
    }
  }, [page, pageSize, query, severityFilter, statusFilter]);
  useEffect(() => {
    void load();
  }, [load]);
  const openDevice = (incident: HuntressIncident) => {
    if (incident.deviceId) navigateTo(`/devices/${incident.deviceId}`);
  };
  const promote = async (incident: HuntressIncident) => {
    setPromotingId(incident.id);
    try {
      const { id } = await promoteToIncident(
        huntressIncidentToIncident(incident),
      );
      navigateTo(`/incidents/${id}`);
    } catch (err) {
      handleActionError(
        err,
        t("securityHuntressIncidentList.failedToCreateIncident"),
      );
    } finally {
      setPromotingId(null);
    }
  };
  const renderDisconnectedBadge = (incident: HuntressIncident) =>
    incident.integrationDisconnected ? (
      <span
        data-testid="huntress-incident-disconnected-badge"
        title={t("securityHuntressIncidentList.disconnectedIntegrationTooltip")}
        className="ml-2 inline-flex rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
      >
        {t("securityHuntressIncidentList.disconnectedIntegration")}
      </span>
    ) : null;

  const renderSeverityBadge = (incident: HuntressIncident) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold",
        badgeClass(incident.severity, severityBadge),
      )}
    >
      {incident.severity ?? "unknown"}
    </span>
  );
  const renderStatusBadge = (incident: HuntressIncident) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold",
        badgeClass(incident.status, statusBadge),
      )}
    >
      {incident.status}
    </span>
  );
  const deviceLabel = (incident: HuntressIncident) =>
    deviceDisplayLabel(incident.deviceDisplayName, incident.deviceHostname, incident.deviceId ?? "-");
  const renderDevice = (incident: HuntressIncident, className?: string) =>
    incident.deviceId ? (
      <DeviceCell
        device={{ id: incident.deviceId, name: deviceLabel(incident), hostname: incident.deviceHostname }}
        showOrg={false}
        className={className}
      />
    ) : (
      deviceLabel(incident)
    );
  const renderActions = (incident: HuntressIncident) => (
    <button
      type="button"
      data-testid={`huntress-promote-${incident.id}`}
      onClick={(event) => {
        event.stopPropagation();
        void promote(incident);
      }}
      disabled={promotingId === incident.id}
      className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
    >
      {promotingId === incident.id && (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      )}
      {t("securityHuntressIncidentList.promoteToIncident")}
    </button>
  );
  // The rows are of another page until its read begins; or the page on screen is
  // gone, and the pager steps back to the last one; or another filter has no count yet.
  const waiting = loading || total === null || readPage !== page || (total !== null && total > 0 && page > Math.ceil(total / pageSize));
  const filtered =
    query.trim() !== "" || severityFilter !== "all" || statusFilter !== "all";
  const clearFilters = () => {
    setQuery("");
    setSeverityFilter("all");
    setStatusFilter("all");
    setPage(1);
    setTotal(null);
  };
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the table: `incidents` was reset to [] on failure, so falling through
  // would show a confident "no incidents" all-clear to someone who simply is not
  // allowed to see them. (#2472)
  if (errorKind === "denied") {
    return (
      <div
        className="rounded-lg border bg-card p-6 shadow-xs"
        data-testid="huntress-list"
      >
        <AccessDenied testId="huntress-denied" />
      </div>
    );
  }
  return (
    <div
      className="rounded-lg border bg-card p-6 shadow-xs"
      data-testid="huntress-list"
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-lg font-semibold">
            {t("securityHuntressIncidentList.huntressIncidents")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {loading
              ? t("securityHuntressIncidentList.loadingFleetIncidents")
              : error || total === null
                ? null
                : t("securityHuntressIncidentList.incidentsMatchYourFilters", {
                  count: total,
                })}
          </p>
        </div>
        <div className="flex flex-1 flex-col gap-2 lg:flex-row lg:items-center lg:justify-end">
          <div className="relative w-full lg:w-64">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              data-testid="huntress-filter-search"
              placeholder={t("securityHuntressIncidentList.searchIncidents")}
              value={query}
              onChange={(event) => changeFilter(setQuery, event.target.value)}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <select
              data-testid="huntress-filter-severity"
              value={severityFilter}
              onChange={(event) => changeFilter(setSeverityFilter, event.target.value)}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">
                {t("securityHuntressIncidentList.allSeverities")}
              </option>
              <option value="low">
                {t("securityHuntressIncidentList.low")}
              </option>
              <option value="medium">
                {t("securityHuntressIncidentList.medium")}
              </option>
              <option value="high">
                {t("securityHuntressIncidentList.high")}
              </option>
              <option value="critical">
                {t("securityHuntressIncidentList.critical")}
              </option>
            </select>
            <select
              data-testid="huntress-filter-status"
              value={statusFilter}
              onChange={(event) => changeFilter(setStatusFilter, event.target.value)}
              className="h-10 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="all">
                {t("securityHuntressIncidentList.allStatuses")}
              </option>
              <option value="open">
                {t("securityHuntressIncidentList.open")}
              </option>
              <option value="in_progress">
                {t("securityHuntressIncidentList.inProgress")}
              </option>
              <option value="resolved">
                {t("securityHuntressIncidentList.resolved")}
              </option>
              <option value="dismissed">
                {t("securityHuntressIncidentList.dismissed")}
              </option>
            </select>
            <button
              type="button"
              onClick={() => void load()}
              className="inline-flex h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted"
            >
              <RefreshCw className="h-4 w-4" />
              {t("securityHuntressIncidentList.refresh")}
            </button>
          </div>
        </div>
      </div>

      <StateRegion label={t("securityHuntressIncidentList.huntressIncidents")}>
      {error ? (
        <div className="mt-6">
          <ErrorState message={error} onRetry={() => void load()} testId="huntress-error" />
        </div>
      ) : !waiting && incidents.length === 0 ? (
        <div className="mt-6">
          <EdrListEmpty
            id="huntress"
            provider="Huntress"
            statusUrl="/huntress/status"
            integrationHref="/integrations#huntress"
            noneText={t("securityHuntressIncidentList.noHuntressIncidentsFound")}
            filtered={filtered}
            onClearFilters={clearFilters}
          />
        </div>
      ) : (
      <ResponsiveTable
        className="mt-6"
        table={
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">
                  {t("securityHuntressIncidentList.device")}
                </th>
                <th className="px-4 py-3">
                  {t("securityHuntressIncidentList.title")}
                </th>
                <th className="px-4 py-3">
                  {t("securityHuntressIncidentList.category")}
                </th>
                <th className="px-4 py-3">
                  {t("securityHuntressIncidentList.severity")}
                </th>
                <th className="px-4 py-3">
                  {t("securityHuntressIncidentList.status")}
                </th>
                <th className="px-4 py-3">
                  {t("securityHuntressIncidentList.reported")}
                </th>
                <th className="px-4 py-3">
                  {t("securityHuntressIncidentList.actions")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {waiting ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-8 text-center text-sm text-muted-foreground"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {t(
                        "securityHuntressIncidentList.loadingHuntressIncidents",
                      )}
                    </span>
                  </td>
                </tr>
              ) : (
                incidents.map((incident) => (
                  <tr
                    key={incident.id}
                    data-testid={`huntress-row-${incident.id}`}
                    onClick={() => openDevice(incident)}
                    className={cn(
                      "text-sm transition hover:bg-muted/40",
                      incident.deviceId && "cursor-pointer",
                    )}
                  >
                    <td className="px-4 py-3 font-medium">
                      {renderDevice(incident)}
                    </td>
                    <td className="px-4 py-3">
                      {incident.title}
                      {renderDisconnectedBadge(incident)}
                    </td>
                    <td className="px-4 py-3">{incident.category ?? "-"}</td>
                    <td className="px-4 py-3">
                      {renderSeverityBadge(incident)}
                    </td>
                    <td className="px-4 py-3">{renderStatusBadge(incident)}</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {formatReported(incident.reportedAt)}
                    </td>
                    <td
                      className="px-4 py-3"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {renderActions(incident)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        }
        cards={
          waiting ? (
            <DataCard>
              <p className="inline-flex items-center justify-center gap-2 py-2 text-center text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("securityHuntressIncidentList.loadingHuntressIncidents")}
              </p>
            </DataCard>
          ) : (
            incidents.map((incident) => (
              <DataCard
                key={incident.id}
                onClick={
                  incident.deviceId ? () => openDevice(incident) : undefined
                }
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate font-semibold">
                      {incident.title}
                      {renderDisconnectedBadge(incident)}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {renderDevice(incident, "[&_span]:text-xs [&_span]:font-normal")}
                    </div>
                  </div>
                  <div className="shrink-0">
                    {renderSeverityBadge(incident)}
                  </div>
                </div>
                <div className="mt-3 space-y-2 border-t pt-3">
                  <CardField label={t("securityHuntressIncidentList.category")}>
                    <span>{incident.category ?? "-"}</span>
                  </CardField>
                  <CardField label={t("securityHuntressIncidentList.status")}>
                    {renderStatusBadge(incident)}
                  </CardField>
                  <CardField label={t("securityHuntressIncidentList.reported")}>
                    <span className="text-xs text-muted-foreground">
                      {formatReported(incident.reportedAt)}
                    </span>
                  </CardField>
                  <CardField label={t("securityHuntressIncidentList.actions")}>
                    <div onClick={(event) => event.stopPropagation()}>
                      {renderActions(incident)}
                    </div>
                  </CardField>
                </div>
              </DataCard>
            ))
          )
        }
      />
      )}
      </StateRegion>
      <ListPager
        page={page}
        pageSize={pageSize}
        pageSizes={PAGE_SIZES}
        total={total}
        pageRowCount={incidents.length}
        onPageChange={setPage}
        onPageSizeChange={(size) => {
          setPageSize(size);
          setPage(1);
        }}
        testId="huntress-pages"
      />
    </div>
  );
}
