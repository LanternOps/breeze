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
import {
  fetchS1Threats,
  runS1ThreatAction,
  type S1Threat,
  type S1ThreatActionType,
} from "../../lib/edr";
import { promoteToIncident, s1ThreatToIncident } from "../../lib/incidents";
import { formatDateTime } from "../../lib/dateTimeFormat";
import {
  ResponsiveTable,
  DataCard,
  CardField,
} from "../shared/ResponsiveTable";
import { FilterSelect } from "../shared/FilterSelect";
import { DeviceCell } from "../shared/list";
import { ConfirmDialog } from "../shared/ConfirmDialog";
/** One device takes one request at a time, whichever of its threats it is for. */
const inFlightKey = (threat: S1Threat) => threat.deviceId ?? `threat:${threat.id}`;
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
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [errorKind, setErrorKind] = useState<LoadErrorKind>("none");
  const [pendingAction, setPendingAction] = useState<{
    threat: S1Threat;
    action: S1ThreatActionType;
  } | null>(null);
  // The ref is the guard (a second click can land before the re-render); the
  // state only draws it.
  const inFlightRef = useRef(new Set<string>());
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(new Set());
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    setErrorKind("none");
    try {
      const result = await fetchS1Threats({
        limit: 100,
        search: query.trim() || undefined,
        severity: severityFilter === "all" ? undefined : severityFilter,
        status: statusFilter === "all" ? undefined : statusFilter,
        start: toStartIso(startDate),
        end: toEndIso(endDate),
      });
      setThreats(result.rows);
      setTotal(result.total);
    } catch (err) {
      const kind = errorKindOf(err);
      setErrorKind(kind);
      // 'denied' renders AccessDenied, which supplies its own copy.
      if (kind === "other") setError(friendlyFetchError(err));
      setThreats([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [endDate, query, severityFilter, startDate, statusFilter]);
  useEffect(() => {
    void load();
  }, [load]);
  const actionLabel: Record<S1ThreatActionType, string> = {
    kill: t("securityS1ThreatList.kill"),
    quarantine: t("securityS1ThreatList.quarantine"),
    rollback: t("securityS1ThreatList.rollback"),
  };
  const confirmText = (threat: S1Threat, action: S1ThreatActionType) => {
    const names = {
      device: deviceDisplayLabel(
        threat.deviceDisplayName,
        threat.deviceName,
        threat.deviceId ?? t("securityS1ThreatList.unknownDevice"),
      ),
      threat: threat.threatName ?? t("securityS1ThreatList.unknownThreat"),
    };
    switch (action) {
      case "kill":
        return {
          title: t("securityS1ThreatList.confirmKillTitle", names),
          message: t("securityS1ThreatList.confirmKillMessage", names),
        };
      case "quarantine":
        return {
          title: t("securityS1ThreatList.confirmQuarantineTitle", names),
          message: t("securityS1ThreatList.confirmQuarantineMessage", names),
        };
      case "rollback":
        return {
          title: t("securityS1ThreatList.confirmRollbackTitle", names),
          message: t("securityS1ThreatList.confirmRollbackMessage", names),
        };
    }
  };
  const doThreatAction = async (
    threat: S1Threat,
    action: S1ThreatActionType,
  ) => {
    const key = inFlightKey(threat);
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setInFlight(new Set(inFlightRef.current));
    const messages = {
      success: t("securityS1ThreatList.actionRequested", {
        action: actionLabel[action],
      }),
      error: t("securityS1ThreatList.actionFailed", {
        action: actionLabel[action],
      }),
    };
    try {
      await runS1ThreatAction(threat.orgId, threat.id, action, messages);
      await load();
    } catch (err) {
      handleActionError(err, messages.error);
    } finally {
      inFlightRef.current.delete(key);
      setInFlight(new Set(inFlightRef.current));
    }
  };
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
    const deviceBusy = inFlight.has(inFlightKey(threat));
    return (
      <div className="flex flex-wrap items-center gap-2">
        {threat.status === "active" &&
          !threat.integrationDisconnected &&
          (["kill", "quarantine", "rollback"] as const).map((action) => (
            <button
              key={action}
              type="button"
              data-testid={`s1-threat-${action}-${threat.id}`}
              onClick={(event) => {
                event.stopPropagation();
                if (inFlightRef.current.has(inFlightKey(threat))) return;
                setPendingAction({ threat, action });
              }}
              // Not `disabled`: the question returns the focus to this button.
              aria-disabled={deviceBusy}
              title={
                deviceBusy
                  ? t("securityS1ThreatList.deviceRequestInFlight")
                  : undefined
              }
              className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            >
              {deviceBusy && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              )}
              {actionLabel[action]}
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
      {error && (
        <div
          className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="s1-error"
        >
          {error}
        </div>
      )}

      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-lg font-semibold">
            {t("securityS1ThreatList.sentineloneThreats")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {loading
              ? t("securityS1ThreatList.loadingFleetThreats")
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
              onChange={(event) => setQuery(event.target.value)}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <FilterSelect
              label={t("securityS1ThreatList.severityFilterLabel")}
              data-testid="s1-filter-severity"
              value={severityFilter}
              onChange={(event) => setSeverityFilter(event.target.value)}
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
              onChange={(event) => setStatusFilter(event.target.value)}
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
                onChange={(event) => setStartDate(event.target.value)}
                className="bg-transparent text-sm focus:outline-hidden"
              />
              <span className="text-muted-foreground">to</span>
              <input
                type="date"
                aria-label={t("securityS1ThreatList.endDate")}
                value={endDate}
                onChange={(event) => setEndDate(event.target.value)}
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
              {loading ? (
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
              ) : threats.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-8 text-center text-sm text-muted-foreground"
                  >
                    {t("securityS1ThreatList.noSentinelOneThreatsFound")}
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
          loading ? (
            <DataCard>
              <p className="inline-flex items-center justify-center gap-2 py-2 text-center text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("securityS1ThreatList.loadingSentinelOneThreats")}
              </p>
            </DataCard>
          ) : threats.length === 0 ? (
            <DataCard>
              <p className="py-2 text-center text-sm text-muted-foreground">
                {t("securityS1ThreatList.noSentinelOneThreatsFound")}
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
      {pendingAction && (
        <ConfirmDialog
          open
          onClose={() => setPendingAction(null)}
          onConfirm={() => {
            setPendingAction(null);
            void doThreatAction(pendingAction.threat, pendingAction.action);
          }}
          {...confirmText(pendingAction.threat, pendingAction.action)}
          confirmLabel={actionLabel[pendingAction.action]}
          confirmTestId="s1-threat-action-confirm"
          dialogTestId="s1-threat-action-dialog"
        />
      )}
    </div>
  );
}
