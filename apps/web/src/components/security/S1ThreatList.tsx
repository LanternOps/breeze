import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { Filter, Loader2, RefreshCw, Search } from "lucide-react";
import { navigateTo } from "@/lib/navigation";
import { cn, friendlyFetchError } from "../../lib/utils";
import { deviceDisplayLabel } from "../../lib/deviceDisplayLabel";
import { errorKindOf, type LoadErrorKind } from "@/lib/httpError";
import AccessDenied from "../shared/AccessDenied";
import { handleActionError } from "../../lib/runAction";
import { fetchS1Threats, type S1Threat } from "../../lib/edr";
import { promoteToIncident, s1ThreatToIncident } from "../../lib/incidents";
import { formatDateTime } from "../../lib/dateTimeFormat";
import {
  ResponsiveTable,
  DataCard,
  CardField,
} from "../shared/ResponsiveTable";
import { FilterSelect } from "../shared/FilterSelect";
import { DeviceCell, ListPager } from "../shared/list";
import { ErrorState, StateRegion } from "../shared/states";
import EdrListEmpty from "./EdrListEmpty";
import type { ListPageSize } from "@breeze/shared";
import {
  ThreatActionDialog,
  threatActionLabel,
  type ThreatActionRequest,
} from "./ThreatActionDialog";
import {
  hasThreatRequest,
  s1RequestKey,
  useThreatRequests,
} from "./threatRequests";
import { S1_ACTIONS, s1ActionName, sendS1ThreatRequest } from "./s1ThreatRequest";
const PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];
const severityBadge: Record<string, string> = {
  low: "bg-blue-500/20 text-blue-700 border-blue-500/30",
  medium: "bg-yellow-500/20 text-yellow-800 border-yellow-500/40",
  high: "bg-orange-500/20 text-orange-700 border-orange-500/40",
  critical: "bg-red-500/20 text-red-700 border-red-500/40",
};
const statusBadge: Record<string, string> = {
  active: "bg-red-500/15 text-red-700 border-red-500/30",
  in_progress: "bg-blue-500/15 text-blue-700 border-blue-500/30",
  quarantined: "bg-amber-500/20 text-amber-800 border-amber-500/40",
  resolved: "bg-emerald-500/20 text-emerald-700 border-emerald-500/40",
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
function formatDetected(value: string | null): string {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : formatDateTime(date);
}
function toStartIso(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
function toEndIso(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  date.setHours(23, 59, 59, 999);
  return date.toISOString();
}
export default function S1ThreatList() {
  const { t } = useTranslation("security");
  const [query, setQuery] = useState("");
  const [severityFilter, setSeverityFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [threats, setThreats] = useState<S1Threat[]>([]);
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
  const [pendingAction, setPendingAction] = useState<ThreatActionRequest | null>(null);
  const inFlight = useThreatRequests();
  const readSeq = useRef(0);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const load = useCallback(async () => {
    // Only the newest read may write: an older answer can come later.
    const seq = ++readSeq.current;
    setLoading(true);
    setError(undefined);
    setErrorKind("none");
    try {
      const result = await fetchS1Threats({
        limit: pageSize,
        offset: (page - 1) * pageSize,
        search: query.trim() || undefined,
        severity: severityFilter === "all" ? undefined : severityFilter,
        status: statusFilter === "all" ? undefined : statusFilter,
        start: toStartIso(startDate),
        end: toEndIso(endDate),
      });
      if (seq !== readSeq.current) return;
      setThreats(result.rows);
      setTotal(result.total);
    } catch (err) {
      if (seq !== readSeq.current) return;
      const kind = errorKindOf(err);
      setErrorKind(kind);
      // 'denied' renders AccessDenied, which supplies its own copy.
      if (kind === "other") setError(friendlyFetchError(err));
      setThreats([]);
    } finally {
      if (seq === readSeq.current) {
        setLoading(false);
        setReadPage(page);
      }
    }
  }, [endDate, page, pageSize, query, severityFilter, startDate, statusFilter]);
  useEffect(() => {
    void load();
  }, [load]);
  // An action can outlast a change of the filters: the read after it takes the
  // ones on screen at that moment.
  const loadRef = useRef(load);
  loadRef.current = load;
  const openDevice = (threat: S1Threat) => {
    if (threat.deviceId) navigateTo(`/devices/${threat.deviceId}`);
  };
  const promote = async (threat: S1Threat) => {
    setPromotingId(threat.id);
    try {
      const { id } = await promoteToIncident(s1ThreatToIncident(threat));
      navigateTo(`/incidents/${id}`);
    } catch (err) {
      handleActionError(err, t("securityS1ThreatList.failedToCreateIncident"));
    } finally {
      setPromotingId(null);
    }
  };
  const renderSeverityBadge = (threat: S1Threat) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold",
        badgeClass(threat.severity, severityBadge),
      )}
    >
      {threat.severity ?? "unknown"}
    </span>
  );
  const renderStatusBadge = (threat: S1Threat) => (
    <span
      className={cn(
        "inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold",
        badgeClass(threat.status, statusBadge),
      )}
    >
      {threat.status}
    </span>
  );
  const renderDisconnectedBadge = (threat: S1Threat) =>
    threat.integrationDisconnected ? (
      <span
        data-testid="s1-threat-disconnected-badge"
        title={t("securityS1ThreatList.disconnectedIntegrationTooltip")}
        className="ml-2 inline-flex rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
      >
        {t("securityS1ThreatList.disconnectedIntegration")}
      </span>
    ) : null;
  const renderDevice = (threat: S1Threat, className?: string) =>
    threat.deviceId ? (
      <DeviceCell
        device={{ id: threat.deviceId, name: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName, threat.deviceId), hostname: threat.deviceName }}
        showOrg={false}
        className={className}
      />
    ) : (
      deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName, "-")
    );
  const renderActions = (threat: S1Threat) => {
    const deviceBusy = inFlight.has(s1RequestKey(threat));
    return (
      <div className="flex flex-wrap items-center gap-2">
        {threat.status === "active" &&
          !threat.integrationDisconnected &&
          S1_ACTIONS.map((action) => (
            <button
              key={action}
              type="button"
              data-testid={`s1-threat-${s1ActionName(action)}-${threat.id}`}
              onClick={(event) => {
                event.stopPropagation();
                if (hasThreatRequest(s1RequestKey(threat))) return;
                setPendingAction({ action, targets: [threat] });
              }}
              // Not `disabled`: the question returns the focus to this button.
              aria-disabled={deviceBusy}
              title={
                deviceBusy
                  ? t("threatActionDialog.deviceInFlight")
                  : undefined
              }
              className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {deviceBusy && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              )}
              {threatActionLabel(t, action)}
            </button>
          ))}
        <button
          type="button"
          data-testid={`s1-promote-${threat.id}`}
          onClick={(event) => {
            event.stopPropagation();
            void promote(threat);
          }}
          disabled={promotingId === threat.id}
          className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-60"
        >
          {promotingId === threat.id && (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          )}
          {t("securityS1ThreatList.promoteToIncident")}
        </button>
      </div>
    );
  };
  // The rows are of another page until its read begins; or the page on screen is
  // gone, and the pager steps back to the last one; or another filter has no count yet.
  const waiting = loading || total === null || readPage !== page || (total !== null && total > 0 && page > Math.ceil(total / pageSize));
  const filtered =
    query.trim() !== "" || severityFilter !== "all" || statusFilter !== "all" || startDate !== "" || endDate !== "";
  const clearFilters = () => {
    setQuery("");
    setSeverityFilter("all");
    setStatusFilter("all");
    setStartDate("");
    setEndDate("");
    setPage(1);
    setTotal(null);
  };
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the table: `threats` was reset to [] on failure, so falling through
  // would show a confident "no threats" all-clear to someone who simply is not
  // allowed to see them. (#2472)
  if (errorKind === "denied") {
    return (
      <div
        className="rounded-lg border bg-card p-6 shadow-xs"
        data-testid="s1-list"
      >
        <AccessDenied testId="s1-denied" />
      </div>
    );
  }
  return (
    <div
      className="rounded-lg border bg-card p-6 shadow-xs"
      data-testid="s1-list"
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-lg font-semibold">
            {t("securityS1ThreatList.sentineloneThreats")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {loading
              ? t("securityS1ThreatList.loadingFleetThreats")
              : error || total === null
                ? null
                : t("securityS1ThreatList.threatsMatchYourFilters", {
                  count: total,
                })}
          </p>
        </div>
        <div className="flex flex-1 flex-col gap-2 lg:flex-row lg:items-center lg:justify-end">
          <div className="relative w-full lg:w-64">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              data-testid="s1-filter-search"
              placeholder={t("securityS1ThreatList.searchThreats")}
              value={query}
              onChange={(event) => changeFilter(setQuery, event.target.value)}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <FilterSelect
              label={t("securityS1ThreatList.severityFilterLabel")}
              data-testid="s1-filter-severity"
              value={severityFilter}
              onChange={(event) => changeFilter(setSeverityFilter, event.target.value)}
            >
              <option value="all">
                {t("securityS1ThreatList.allSeverities")}
              </option>
              <option value="low">{t("securityS1ThreatList.low")}</option>
              <option value="medium">{t("securityS1ThreatList.medium")}</option>
              <option value="high">{t("securityS1ThreatList.high")}</option>
              <option value="critical">
                {t("securityS1ThreatList.critical")}
              </option>
            </FilterSelect>
            <FilterSelect
              label={t("securityS1ThreatList.statusFilterLabel")}
              data-testid="s1-filter-status"
              value={statusFilter}
              onChange={(event) => changeFilter(setStatusFilter, event.target.value)}
            >
              <option value="all">
                {t("securityS1ThreatList.allStatuses")}
              </option>
              <option value="active">{t("securityS1ThreatList.active")}</option>
              <option value="in_progress">
                {t("securityS1ThreatList.inProgress")}
              </option>
              <option value="quarantined">
                {t("securityS1ThreatList.quarantined")}
              </option>
              <option value="resolved">
                {t("securityS1ThreatList.resolved")}
              </option>
            </FilterSelect>
            <div className="flex flex-wrap items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
              <Filter className="h-4 w-4 text-muted-foreground" />
              <input
                type="date"
                aria-label={t("securityS1ThreatList.startDate")}
                value={startDate}
                onChange={(event) => changeFilter(setStartDate, event.target.value)}
                className="bg-transparent text-sm focus:outline-hidden"
              />
              <span className="text-muted-foreground">to</span>
              <input
                type="date"
                aria-label={t("securityS1ThreatList.endDate")}
                value={endDate}
                onChange={(event) => changeFilter(setEndDate, event.target.value)}
                className="bg-transparent text-sm focus:outline-hidden"
              />
            </div>
            <button
              type="button"
              onClick={() => void load()}
              className="inline-flex h-10 items-center gap-2 rounded-md border bg-background px-3 text-sm hover:bg-muted"
            >
              <RefreshCw className="h-4 w-4" />
              {t("securityS1ThreatList.refresh")}
            </button>
          </div>
        </div>
      </div>

      <StateRegion label={t("securityS1ThreatList.sentineloneThreats")}>
      {error ? (
        <div className="mt-6">
          <ErrorState message={error} onRetry={() => void load()} testId="s1-error" />
        </div>
      ) : !waiting && threats.length === 0 ? (
        <div className="mt-6">
          <EdrListEmpty
            id="s1"
            provider="SentinelOne"
            statusUrl="/s1/status"
            integrationHref="/integrations#sentinelone"
            noneText={t("securityS1ThreatList.noSentinelOneThreatsFound")}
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
                  {t("securityS1ThreatList.device")}
                </th>
                <th className="px-4 py-3">
                  {t("securityS1ThreatList.threat")}
                </th>
                <th className="px-4 py-3">
                  {t("securityS1ThreatList.severity")}
                </th>
                <th className="px-4 py-3">
                  {t("securityS1ThreatList.status")}
                </th>
                <th className="px-4 py-3">
                  {t("securityS1ThreatList.detected")}
                </th>
                <th className="px-4 py-3">
                  {t("securityS1ThreatList.actions")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {waiting ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-8 text-center text-sm text-muted-foreground"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {t("securityS1ThreatList.loadingSentinelOneThreats")}
                    </span>
                  </td>
                </tr>
              ) : (
                threats.map((threat) => (
                  <tr
                    key={threat.id}
                    data-testid={`s1-row-${threat.id}`}
                    onClick={() => openDevice(threat)}
                    className={cn(
                      "text-sm transition hover:bg-muted/40",
                      threat.deviceId && "cursor-pointer",
                    )}
                  >
                    <td className="px-4 py-3 font-medium">
                      {renderDevice(threat)}
                    </td>
                    <td className="px-4 py-3">
                      {threat.threatName ??
                        t("securityS1ThreatList.unknownThreat")}
                      {renderDisconnectedBadge(threat)}
                    </td>
                    <td className="px-4 py-3">{renderSeverityBadge(threat)}</td>
                    <td className="px-4 py-3">{renderStatusBadge(threat)}</td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {formatDetected(threat.detectedAt)}
                    </td>
                    <td
                      className="px-4 py-3"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {renderActions(threat)}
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
                {t("securityS1ThreatList.loadingSentinelOneThreats")}
              </p>
            </DataCard>
          ) : (
            threats.map((threat) => (
              <DataCard
                key={threat.id}
                onClick={threat.deviceId ? () => openDevice(threat) : undefined}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate font-semibold">
                      {threat.threatName ??
                        t("securityS1ThreatList.unknownThreat")}
                      {renderDisconnectedBadge(threat)}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {renderDevice(threat, "[&_span]:text-xs [&_span]:font-normal")}
                    </div>
                  </div>
                  <div className="shrink-0">{renderSeverityBadge(threat)}</div>
                </div>
                <div className="mt-3 space-y-2 border-t pt-3">
                  <CardField label={t("securityS1ThreatList.status")}>
                    {renderStatusBadge(threat)}
                  </CardField>
                  <CardField label={t("securityS1ThreatList.detected")}>
                    <span className="text-xs text-muted-foreground">
                      {formatDetected(threat.detectedAt)}
                    </span>
                  </CardField>
                  <CardField label={t("securityS1ThreatList.actions")}>
                    <div onClick={(event) => event.stopPropagation()}>
                      {renderActions(threat)}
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
        pageRowCount={threats.length}
        onPageChange={setPage}
        onPageSizeChange={(size) => {
          setPageSize(size);
          setPage(1);
        }}
        testId="s1-pages"
      />
      {pendingAction && (
        <ThreatActionDialog
          request={pendingAction}
          onClose={() => setPendingAction(null)}
          onConfirm={() => {
            setPendingAction(null);
            void sendS1ThreatRequest(t, pendingAction, () => loadRef.current());
          }}
        />
      )}
    </div>
  );
}
