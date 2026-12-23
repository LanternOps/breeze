import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Bell, BellOff, Calendar, CheckCircle, Loader2, XCircle } from "lucide-react";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { fetchWithAuth } from "../../stores/auth";
import HashLink from "../shared/HashLink";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { usePermissions } from "../../lib/permissions";
import { useAlertActions } from "../alerts/useAlertActions";
import AlertActionDialogs from "../alerts/AlertActionDialogs";
import AlertSuppressedUntil from "../alerts/AlertSuppressedUntil";
import ResolveButton from "../alerts/ResolveButton";

type AlertItem = {
  id?: string;
  title?: string;
  severity?: string;
  level?: string;
  message?: string;
  summary?: string;
  status?: string;
  createdAt?: string;
  timestamp?: string;
  suppressedUntil?: string | null;
};

type DeviceAlertHistoryProps = {
  deviceId: string;
  timezone?: string;
  showFilters?: boolean;
  limit?: number;
};

// Severity badges use the same semantic-token vocabulary as the device status
// badge (DeviceDetails statusColors) and the warranty card — one consistent
// `bg-X/15 text-X border-X/30` pattern across the whole device surface, instead
// of three divergent raw-palette systems (#device-overview-polish).
const severityStyles: Record<string, string> = {
  critical: "bg-destructive/15 text-destructive border-destructive/30",
  error: "bg-destructive/15 text-destructive border-destructive/30",
  warning: "bg-warning/15 text-warning border-warning/30",
  info: "bg-info/15 text-info border-info/30",
};

type ActionableItem = { id: string; title: string; status: string };

function formatDateTime(value?: string, timezone?: string) {
  if (!value) return "Not reported";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : formatUserDateTime(date, timezone ? { timeZone: timezone } : undefined);
}

export default function DeviceAlertHistory({
  deviceId,
  timezone,
  showFilters = true,
  limit,
}: DeviceAlertHistoryProps) {
  const { t } = useTranslation("devices");
  const { t: ta } = useTranslation("alerts");
  const { can } = usePermissions();
  // UX gate only — mirrors requirePermission on the /alerts/:id/* routes.
  const canAck = can("alerts", "acknowledge");
  const canWrite = can("alerts", "write");
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [siteTimezone, setSiteTimezone] = useState<string | undefined>(
    timezone,
  );
  const [startDateInput, setStartDateInput] = useState("");
  const [endDateInput, setEndDateInput] = useState("");
  const [appliedRange, setAppliedRange] = useState({
    startDate: "",
    endDate: "",
  });

  // Use provided timezone, fetched siteTimezone, or browser default
  const effectiveTimezone =
    timezone ??
    siteTimezone ??
    Intl.DateTimeFormat().resolvedOptions().timeZone;

  // Only the newest read may draw: one that left before a later action or range
  // would bring the old rows back. It also ends the spinner of the read it replaces.
  const newestRead = useRef(0);
  const fetchAlerts = useCallback(
    async (
      range?: { startDate: string; endDate: string },
      opts?: { silent?: boolean },
    ) => {
      const read = ++newestRead.current;
      if (!opts?.silent) setLoading(true);
      if (!opts?.silent) setError(undefined);
      try {
        const params = new URLSearchParams();
        const startDate = range?.startDate ?? appliedRange.startDate;
        const endDate = range?.endDate ?? appliedRange.endDate;
        if (startDate) params.set("startDate", startDate);
        if (endDate) params.set("endDate", endDate);
        const response = await fetchWithAuth(
          `/devices/${deviceId}/alerts?${params}`,
        );
        if (!response.ok) throw new Error("Failed to fetch alert history");
        const json = await response.json();
        if (read !== newestRead.current) return;
        const payload = json?.data ?? json;
        setAlerts(Array.isArray(payload) ? payload : []);
        if (json?.timezone || json?.siteTimezone) {
          setSiteTimezone(json.timezone ?? json.siteTimezone);
        }
      } catch (err) {
        if (read !== newestRead.current) return;
        // A silent post-action refetch must not replace an already-patched list
        // with the blocking error screen; the action itself succeeded.
        if (opts?.silent) {
          console.error("[device-alerts] post-action refetch failed", err);
          return;
        }
        setError(
          err instanceof Error
            ? err.message
            : t("deviceAlertHistory.failedToFetchAlertHistory"),
        );
      } finally {
        if (read === newestRead.current) setLoading(false);
      }
    },
    [appliedRange.endDate, appliedRange.startDate, deviceId],
  );

  useEffect(() => {
    fetchAlerts();
  }, [fetchAlerts]);

  // This route does not carry the end of a suppression; the alerts list does.
  // One more read, only when a suppressed alert is shown. Without an answer the
  // row makes no claim about the end.
  const canReadAlerts = can("alerts", "read");
  const hasSuppressed = alerts.some((a) => a.status === "suppressed" && a.suppressedUntil === undefined);
  const [suppressionEnds, setSuppressionEnds] = useState<ReadonlyMap<string, string | null>>(new Map());
  useEffect(() => {
    if (!hasSuppressed || !canReadAlerts) return;
    let current = true;
    void (async () => {
      try {
        const response = await fetchWithAuth(
          `/alerts?${new URLSearchParams({ deviceId, status: "suppressed", limit: "100" })}`,
          // Like the rows: the device decides, not the organization in the header.
          { skipOrgIdInjection: true },
        );
        if (!response.ok) throw new Error(`suppressed alerts: ${response.status}`);
        const rows: { id: string; suppressedUntil?: string | null }[] = (await response.json())?.data ?? [];
        if (current) setSuppressionEnds(new Map(rows.flatMap((r) => (r.suppressedUntil === undefined ? [] : [[r.id, r.suppressedUntil] as const]))));
      } catch (err) {
        console.error("[device-alerts] reading the ends of suppressions failed", err);
        if (current) setSuppressionEnds(new Map());
      }
    })();
    return () => {
      current = false;
    };
    // `alerts`: a re-read of the rows reads the ends again.
  }, [alerts, canReadAlerts, deviceId, hasSuppressed]);

  const patchAlert = useCallback((id: string, patch: Record<string, unknown>) => {
    setAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));
    // The re-read that follows drops the end again, so it is kept here as well.
    if ("suppressedUntil" in patch) {
      setSuppressionEnds((prev) => new Map(prev).set(id, patch.suppressedUntil as string | null));
    }
  }, []);

  const actions = useAlertActions<ActionableItem>({
    // Silent refetch: no full-tab spinner, the row updates in place.
    refresh: () => fetchAlerts(undefined, { silent: true }),
    patchAlert,
  });

  const visibleAlerts = useMemo(() => {
    if (!limit) return alerts;
    return alerts.slice(0, limit);
  }, [alerts, limit]);

  const handleApply = () => {
    const range = { startDate: startDateInput, endDate: endDateInput };
    setAppliedRange(range);
    fetchAlerts(range);
  };

  const handleClear = () => {
    setStartDateInput("");
    setEndDateInput("");
    setAppliedRange({ startDate: "", endDate: "" });
    fetchAlerts({ startDate: "", endDate: "" });
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceAlertHistory.loadingAlertHistory")}
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => fetchAlerts()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceAlertHistory.retry")}{" "}
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-lg font-semibold">
            {t("deviceAlertHistory.alertHistory")}
          </h2>
        </div>
        {/* #9030: the date filter is secondary to the list — outline/ghost
            controls, right-aligned. */}
        {showFilters && (
          <div className="flex flex-wrap items-center gap-2 text-sm sm:justify-end">
            <div className="relative">
              <Calendar className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="date"
                value={startDateInput}
                onChange={(event) => setStartDateInput(event.target.value)}
                className="h-9 rounded-md border bg-background pl-8 pr-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <span className="text-xs text-muted-foreground">
              {t("deviceAlertHistory.to")}
            </span>
            <div className="relative">
              <Calendar className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="date"
                value={endDateInput}
                onChange={(event) => setEndDateInput(event.target.value)}
                className="h-9 rounded-md border bg-background pl-8 pr-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <button
              type="button"
              onClick={handleApply}
              className="h-9 rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
            >
              {t("deviceAlertHistory.apply")}{" "}
            </button>
            <button
              type="button"
              onClick={handleClear}
              className="h-9 rounded-md px-3 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {t("deviceAlertHistory.clear")}{" "}
            </button>
          </div>
        )}
      </div>
      {/* #9030: one border — rows are a divided list inside the tab card, not
          bordered cards nested in it. */}
      <div className="mt-4 divide-y border-t">
        {visibleAlerts.length === 0 ? (
          <p className="pt-4 text-sm text-muted-foreground">
            {t("deviceAlertHistory.noAlertsReportedForThisDevice")}
          </p>
        ) : (
          visibleAlerts.map((alert, index) => {
            const severity = (
              alert.severity ||
              alert.level ||
              "info"
            ).toLowerCase();
            const badgeStyle =
              severityStyles[severity] ||
              "bg-muted/40 text-muted-foreground border-muted";
            const alertId = alert.id;
            const status = (alert.status || "").toLowerCase();
            const title = alert.title || alert.summary || alert.message || "Alert reported";
            const actionable: ActionableItem | null = alertId
              ? { id: alertId, title, status }
              : null;
            const isSubmitting = !!alertId && actions.submittingIds.has(alertId);
            const isOpen = status === "active" || status === "acknowledged";
            const showSuppress =
              status !== "suppressed" &&
              status !== "resolved" &&
              status !== "dismissed";
            return (
              <div
                key={
                  alert.id ??
                  `${alert.message ?? alert.summary ?? "alert"}-${index}`
                }
                data-testid={alertId ? `device-alert-row-${alertId}` : undefined}
                className="py-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    {alertId ? (
                      <a
                        href={`/alerts/${alertId}`}
                        data-testid={`device-alert-link-${alertId}`}
                        className="text-sm font-medium hover:underline"
                      >
                        {title}
                      </a>
                    ) : (
                      <p className="text-sm font-medium">{title}</p>
                    )}
                    <p className="mt-1 text-xs text-muted-foreground">
                      {formatDateTime(
                        alert.createdAt || alert.timestamp,
                        effectiveTimezone,
                      )}
                    </p>
                    {alertId && (
                      <AlertSuppressedUntil
                        status={status}
                        suppressedUntil={alert.suppressedUntil === undefined ? suppressionEnds.get(alertId) : alert.suppressedUntil}
                        className="mt-1"
                      />
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {status && (
                      <span
                        data-testid={alertId ? `device-alert-status-${alertId}` : undefined}
                        className="inline-flex items-center rounded-full border bg-muted/40 px-2.5 py-1 text-xs font-medium text-muted-foreground"
                      >
                        {ta(/* i18n-dynamic */ `alertDetails.status.${status}`, { defaultValue: status })}
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${badgeStyle}`}
                    >
                      {severity}
                    </span>
                  </div>
                </div>
                {actionable && (canAck || canWrite) && (
                  <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
                    {isSubmitting ? (
                      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                    ) : (
                      <>
                        {canAck && status === "active" && (
                          <button
                            type="button"
                            data-testid={`device-alert-ack-${actionable.id}`}
                            onClick={() => void actions.acknowledge(actionable)}
                            aria-label={ta("alertList.acknowledgeAlert", { title })}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            <CheckCircle className="h-3.5 w-3.5" />
                            {ta("alertList.ack")}
                          </button>
                        )}
                        {canWrite && isOpen && (
                          <ResolveButton
                            alertTitle={title}
                            look="row"
                            testId={`device-alert-resolve-${actionable.id}`}
                            onResolve={() => actions.requestResolve(actionable)}
                          />
                        )}
                        {canWrite && showSuppress && (
                          <button
                            type="button"
                            data-testid={`device-alert-suppress-${actionable.id}`}
                            onClick={() => actions.requestSuppress(actionable)}
                            aria-label={ta("alertList.suppressAlert", { title })}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            <BellOff className="h-3.5 w-3.5" />
                            {ta("alertList.suppress")}
                          </button>
                        )}
                        {canWrite && status === "suppressed" && (
                          <button
                            type="button"
                            data-testid={`device-alert-unsuppress-${actionable.id}`}
                            onClick={() => void actions.unsuppress(actionable)}
                            title={ta("alertActions.endSuppressionHint")}
                            aria-label={ta("alertActions.endSuppressionFor", { title })}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            <Bell className="h-3.5 w-3.5" />
                            {ta("alertActions.endSuppression")}
                          </button>
                        )}
                        {canWrite && status !== "dismissed" && (
                          <button
                            type="button"
                            data-testid={`device-alert-dismiss-${actionable.id}`}
                            onClick={() => actions.requestDismiss(actionable)}
                            title={ta("alertDetails.dismissPermanentlyHidesThisAlertForGood")}
                            aria-label={ta("alertList.dismissAlert", { title })}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            {ta("alertList.dismiss")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      {limit && alerts.length > limit && (
        <HashLink
          hash="alerts"
          className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
        >
          {t("deviceAlertHistory.viewAll")} {alerts.length}{" "}
          {t("deviceAlertHistory.alerts")}{" "}
          <span aria-hidden="true">{t("deviceAlertHistory.text")}</span>
        </HashLink>
      )}
      <AlertActionDialogs actions={actions} />
    </div>
  );
}
